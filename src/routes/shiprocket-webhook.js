const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Shipment } = require('../models/shipment');
const { Order } = require('../models/order');
const { verifyShiprocketSignature, logWebhookFailure } = require('../middleware/webhookSecurity');
const domainEvents = require('../services/domainEvents');
const { normalizeShiprocketStatus, isForwardOrEqual, SHIPMENT_TO_ORDER_STATUS } = require('../services/shiprocketStatus');
const { assertSandboxDbIsolation } = require('../services/shiprocket.service');

const router = express.Router();

// Shiprocket webhook payload (per official docs):
//   awb, courier_name, current_status, current_status_id, shipment_status,
//   shipment_status_id, current_timestamp, order_id (channel order id = our
//   orderNumber), sr_order_id, awb_assigned_date, pickup_scheduled_date, etd,
//   scans[], is_return, channel_id, pod_status, pod, return_awb_code (newer)
// Security: shared token sent as `x-api-key` header (configured in dashboard).
// There is NO HMAC signature header in the official spec — x-api-key is the
// only accepted credential; verifyShiprocketSignature enforces it.

const ORDER_STATUS_RANK = {
  new: 1,
  processing: 2,
  paid: 3,
  paid_but_shipment_failed: 3,
  shipped: 4,
  delivered: 5,
  cancelled: 6,
  returned: 6,
};

function buildEventKey(body) {
  const parts = [
    body.awb || body.return_awb_code || '',
    body.order_id || '',
    body.sr_order_id || '',
    body.current_timestamp || body.etd || '',
    body.shipment_status || '',
    body.current_status || '',
    body.shipment_status_id || body.current_status_id || '',
  ];
  if (parts.every((p) => !String(p).trim())) return '';
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
}

function parseShiprocketDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // Formats seen: "23 05 2023 11:43:52", "2023-05-23 15:40:19", ISO.
  let d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d;
  const m = s.match(/(\d{2})\s+(\d{2})\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0)));
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
}

async function handleShiprocketWebhook(req, res) {
  try {
    // Sandbox mode must be isolated to the dedicated sandbox database.
    assertSandboxDbIsolation();
    const ip = req.ip || req.connection.remoteAddress;
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch (e) {
      return res.status(400).json({ ok: false, message: 'Invalid JSON body' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ ok: false, message: 'Invalid payload' });
    }

    // 1. Verification — official mechanism is the x-api-key shared token.
    const apiKey = req.headers['x-api-key'] || req.headers['x_api_key'] || '';
    const sigVerify = verifyShiprocketSignature({ apiKey });
    if (!sigVerify.ok) {
      logWebhookFailure('Shiprocket', sigVerify.reason, ip, body);
      return res.status(401).json({ ok: false, message: 'Webhook verification failed', reason: sigVerify.reason });
    }

    // 2. Extract fields (official payload)
    const awb = String(body.awb || '').trim();
    const returnAwb = String(body.return_awb_code || '').trim();
    const orderNumber = String(body.order_id || '').trim(); // channel order id
    const srOrderId = String(body.sr_order_id || '');
    const statusRaw = body.shipment_status ?? body.current_status ?? body.status;
    let currentStatus = normalizeShiprocketStatus(statusRaw);
    const isReturn = body.is_return === true || String(body.is_return) === '1';
    // A "delivered" scan on the return leg means the goods are back —
    // treat it as the terminal return, not an outbound delivery.
    if (isReturn && currentStatus === 'delivered') currentStatus = 'returned';
    const now = new Date();

    if (!awb && !returnAwb && !orderNumber) {
      return res.status(400).json({ ok: false, message: 'Missing AWB or order_id' });
    }

    // 3. Locate the shipment (AWB, return AWB, or channel order number)
    let shipment = null;
    const awbCandidates = [awb, returnAwb].filter(Boolean);
    if (awbCandidates.length) {
      shipment = await Shipment.findOne({ awbNumber: { $in: awbCandidates } });
      if (!shipment) {
        shipment = await Shipment.findOne({ returnAwbNumber: { $in: awbCandidates } });
      }
    }
    if (!shipment && orderNumber) {
      const order = await Order.findOne({ orderNumber });
      if (order) shipment = await Shipment.findOne({ order: order._id });
    }
    if (!shipment && srOrderId) {
      shipment = await Shipment.findOne({ shiprocketOrderId: String(srOrderId) });
    }

    // Unknown shipment: acknowledge so Shiprocket does not retry forever.
    if (!shipment) {
      return res.status(200).json({ ok: true, received: true, updated: false, message: 'Shipment not found' });
    }

    // 4. Atomic idempotency — Shiprocket sends no event_id, so derive a
    //    stable key and claim it in a single conditional update. Concurrent
    //    duplicates lose the race and are acknowledged without reprocessing.
    //    webhookEvents/eventHistory are bounded ($slice) to cap growth.
    const eventKey = buildEventKey(body);
    const historyItem = {
      status: currentStatus || String(statusRaw || 'unknown'),
      at: now,
      raw: body,
    };

    if (eventKey) {
      const claim = await Shipment.findOneAndUpdate(
        { _id: shipment._id, 'webhookEvents.eventKey': { $ne: eventKey } },
        {
          $push: {
            webhookEvents: { $each: [{ eventKey, at: now }], $slice: -200 },
            eventHistory: { $each: [historyItem], $slice: -100 },
          },
          $set: { updatedAt: now },
        },
      );
      if (!claim) {
        return res.status(200).json({ ok: true, received: true, updated: false, duplicate: true });
      }
    } else {
      await Shipment.updateOne(
        { _id: shipment._id },
        { $push: { eventHistory: { $each: [historyItem], $slice: -100 } }, $set: { updatedAt: now } },
      );
    }

    const shipmentSet = {
      shiprocketRawStatus: String(statusRaw || ''),
      lastSyncAt: now,
      updatedAt: now,
    };

    // Record the return AWB if the webhook carried one.
    if (returnAwb && !shipment.returnAwbNumber) {
      shipmentSet.returnAwbNumber = returnAwb;
    }
    // Store Shiprocket ids if missing locally.
    if (srOrderId && !shipment.shiprocketOrderId) {
      shipmentSet.shiprocketOrderId = srOrderId;
    }

    const etdDate = parseShiprocketDate(body.etd);
    if (etdDate && !shipment.estimatedDelivery) {
      shipmentSet.estimatedDelivery = etdDate;
    }

    // 5. Status update with regression guard.
    let appliedStatus = null;
    if (currentStatus) {
      const currentShipmentStatus = String(shipment.status || 'new');
      // 'cancelled'/'returned' are fully terminal; 'delivered' may still
      // advance into the return leg (handled by isForwardOrEqual).
      const terminal = ['cancelled', 'returned'].includes(currentShipmentStatus);
      const forward = isForwardOrEqual(currentShipmentStatus, currentStatus);

      if (!terminal && forward && currentStatus !== currentShipmentStatus) {
        appliedStatus = currentStatus;
        shipmentSet.status = currentStatus;
        if (currentStatus === 'shipped') shipmentSet.shippedAt = now;
        if (currentStatus === 'delivered') shipmentSet.deliveredAt = now;
        if (currentStatus === 'cancelled') shipmentSet.cancelledAt = now;
        if (currentStatus === 'returned') shipmentSet.returnedAt = now;
        if (isReturn && currentStatus === 'returned') shipmentSet.returnedAt = now;
      } else if (terminal && currentStatus !== currentShipmentStatus) {
        // Terminal shipment states never regress via webhook.
        console.log(`[WEBHOOK] Ignoring ${currentStatus} for terminal shipment ${shipment._id} (${currentShipmentStatus})`);
      }
    } else {
      console.log(`[WEBHOOK] Unknown Shiprocket status "${statusRaw}" for shipment ${shipment._id} — recording event only`);
    }

    // eventHistory/webhookEvents were already appended atomically above.
    await Shipment.updateOne({ _id: shipment._id }, { $set: shipmentSet });

    // 6. Order status sync — advance only, never regress, never override
    //    terminal states or a more recent admin manual change.
    if (appliedStatus) {
      const desiredOrderStatus = SHIPMENT_TO_ORDER_STATUS[appliedStatus];
      const order = await Order.findById(shipment.order);
      if (order && desiredOrderStatus) {
        const orderTerminal = ['delivered', 'cancelled', 'returned'].includes(order.status);
        const orderRank = ORDER_STATUS_RANK[order.status] ?? 0;
        const desiredRank = ORDER_STATUS_RANK[desiredOrderStatus] ?? 0;

        const lastAdmin = (order.statusHistory || []).find((h) => h.source === 'admin');
        const adminRecentlyChanged = lastAdmin && (Date.now() - new Date(lastAdmin.at).getTime()) < 10 * 60 * 1000;

        if (!orderTerminal && desiredRank >= orderRank && !adminRecentlyChanged) {
          await Order.updateOne(
            { _id: order._id },
            {
              $set: {
                status: desiredOrderStatus,
                adminStatus: String(statusRaw || ''),
                [`statusTimestamps.${desiredOrderStatus}`]: now.toISOString(),
                'shiprocket.orderId': srOrderId || order.shiprocket?.orderId || '',
                'shiprocket.lastWebhookAt': now.toISOString(),
                'shiprocket.lastSyncAt': now,
              },
              $push: {
                statusHistory: { status: desiredOrderStatus, at: now.toISOString(), source: 'shiprocket' },
              },
            }
          );

          // Domain events — only on real transitions (dedupe prevents repeats)
          try {
            const updatedOrder = await Order.findById(order._id).populate('user');
            const io = req.app.get('io');
            if (updatedOrder && updatedOrder.user) {
              if (desiredOrderStatus === 'shipped') {
                domainEvents.emit('order:shipped', { user: updatedOrder.user, order: updatedOrder, shipment, io });
              }
              if (desiredOrderStatus === 'delivered') {
                domainEvents.emit('order:delivered', { user: updatedOrder.user, order: updatedOrder, io });
              }
              if (desiredOrderStatus === 'cancelled') {
                domainEvents.emit('order:cancelled', { user: updatedOrder.user, order: updatedOrder, by: 'shiprocket', io });
              }
            }
          } catch (e) {
            console.error('Shiprocket domain event emit error:', e);
          }
        }
      }
    }

    // 7. Socket notifications
    try {
      const io = req.app.get('io');
      if (io) {
        const fresh = await Shipment.findById(shipment._id).lean();
        const payload = {
          id: String(shipment._id),
          orderId: String(shipment.order),
          awbNumber: fresh?.awbNumber || shipment.awbNumber,
          courierName: fresh?.courierName || shipment.courierName,
          status: appliedStatus || shipment.status,
          rawStatus: String(statusRaw || ''),
          updatedAt: now.toISOString(),
        };

        io.to('admin').emit('shipment:status_changed', payload);

        const orderForUser = await Order.findById(shipment.order).select('user customer.email orderNumber status').lean();
        if (orderForUser) {
          const userId = orderForUser.user ? String(orderForUser.user) : '';
          const email = String(orderForUser.customer?.email || '').toLowerCase();
          if (userId) {
            io.to(`user:${userId}`).emit('shipment:status_changed', payload);
            io.to(`user_${userId}`).emit('shipment:status_changed', payload);
          }
          if (email) io.to(`user_email:${email}`).emit('shipment:status_changed', payload);
        }
      }
    } catch (e) {
      console.error('Shiprocket socket emit error:', e);
    }

    return res.status(200).json({ ok: true, received: true, updated: Boolean(appliedStatus) });
  } catch (e) {
    console.error('Shiprocket webhook error:', e);
    return res.status(500).json({ ok: false, message: 'Webhook processing failed' });
  }
}

router.post('/webhook/shiprocket', express.raw({ type: 'application/json' }), handleShiprocketWebhook);

// Alias so the router can be mounted at /api/shiprocket/webhook.
router.post('/', express.raw({ type: 'application/json' }), handleShiprocketWebhook);

module.exports = router;
