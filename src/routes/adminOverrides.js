const express = require('express');
const mongoose = require('mongoose');
const { Shipment } = require('../models/shipment');
const { Order } = require('../models/order');
const { Payment } = require('../models/payment');
const { validateTransition } = require('../middleware/stateMachine');
const domainEvents = require('../services/domainEvents');
const phonepeService = require('../services/phonepe.service');
const { authenticateAny } = require('../middleware/authAny');
const { adminRouter: directUpiAdminRouter } = require('./directUpi');

const router = express.Router();
router.use('/payments/direct-upi', directUpiAdminRouter);

// Admin-only guard used by the admin mutation endpoints below.
function adminOnly(req, res, next) {
  if (!req.admin) {
    return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
  }
  next();
}

// Admin: list refund requests (pending/approved/completed)
router.get('/refund-requests', authenticateAny, async (req, res) => {
  try {
    if (!req.admin) {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const status = String(req.query?.status || '').trim();
    const q = {};
    if (status) q.status = status;

    const docs = await db.collection('refund_requests')
      .find(q)
      .sort({ createdAt: -1, _id: -1 })
      .limit(200)
      .toArray();

    return res.json({ success: true, data: docs.map((d) => ({ ...d, id: String(d._id) })) });
  } catch (e) {
    console.error('Admin refund-requests list error:', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Admin: approve refund request (sets refundDueAt = approvedAt + 3 days)
router.post('/refund-requests/:id/approve', authenticateAny, async (req, res) => {
  try {
    if (!req.admin) {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const id = String(req.params.id || '').trim();
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid refund request id' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const nowIso = new Date().toISOString();
    const dueIso = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

    const reqId = new mongoose.Types.ObjectId(id);
    const existing = await db.collection('refund_requests').findOne({ _id: reqId });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Refund request not found' });
    }

    const currentStatus = String(existing.status || '').trim();
    if (currentStatus !== 'pending_admin_approval') {
      return res.status(400).json({ success: false, message: `Refund request not approvable from status ${currentStatus || 'unknown'}` });
    }

    await db.collection('refund_requests').updateOne(
      { _id: reqId },
      {
        $set: {
          status: 'approved',
          approvedAt: nowIso,
          refundDueAt: dueIso,
          updatedAt: nowIso,
          approvedByAdminId: String(req.admin._id),
        },
      },
    );

    try {
      const paymentId = String(existing.paymentId || '').trim();
      const orderId = String(existing.orderId || '').trim();
      const payment = paymentId && mongoose.Types.ObjectId.isValid(paymentId) ? await Payment.findById(paymentId) : null;
      const order = orderId && mongoose.Types.ObjectId.isValid(orderId) ? await Order.findById(orderId).lean() : null;
      if (payment && order && payment.user) {
        const user = await require('../models/user').UserModel.findById(payment.user);
        if (user) {
          domainEvents.emit('refund:approved', {
            user,
            order,
            payment,
            refundDueAtIso: dueIso,
          });
        }
      }
    } catch (e) {
      console.error('Refund approval email emit error:', e);
    }

    return res.json({ success: true, message: 'Refund approved', data: { id, status: 'approved', refundDueAt: dueIso } });
  } catch (e) {
    console.error('Admin refund approve error:', e);
    return res.status(500).json({ success: false, message: 'Server error', error: e.message });
  }
});

// Admin: retry Shiprocket shipment creation for an order
router.post('/shipments/:orderId/retry', authenticateAny, adminOnly, async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid orderId' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const shipment = await Shipment.findOne({ order: orderId });
    if (!shipment) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    // Respect the SHIPROCKET_ENABLED master switch — same guard as
    // /api/admin/shipping/*; disabled means zero outbound Shiprocket calls.
    const { isShiprocketEnabled } = require('../services/shiprocket.service');
    if (!isShiprocketEnabled()) {
      return res.status(503).json({
        success: false,
        code: 'SHIPROCKET_NOT_CONFIGURED',
        message: 'Shiprocket is disabled on the server (SHIPROCKET_ENABLED=false or missing credentials).',
      });
    }

    // Idempotent shipment creation via the lifecycle helper (claims a
    // 'creating' slot so concurrent retries cannot duplicate Shiprocket orders).
    try {
      const { ensureShipmentForOrder, toShiprocketPaymentMethod } = require('../services/shipmentLifecycle');
      const result = await ensureShipmentForOrder(order, { paymentMethod: toShiprocketPaymentMethod(order) });
      if (result.ok) {
        // Update order to paid if it was processing with pending shipment
        if (order.status === 'processing') {
          await Order.updateOne(
            { _id: order._id },
            {
              $set: { status: 'paid' },
              $push: {
                statusHistory: { status: 'paid', at: new Date().toISOString(), source: 'admin_retry' },
              },
            }
          );
        }
        return res.json({
          success: true,
          message: result.created ? 'Shipment created' : 'Shipment already exists',
          data: { shipment: result.shipment, shiprocket: result.result },
        });
      }
      throw result.error || new Error('Shiprocket API error');
    } catch (e) {
      await Shipment.updateOne(
        { _id: shipment._id },
        {
          $set: { lastError: e.message, lastRetryAt: new Date() },
          $push: {
            eventHistory: { status: 'failed', at: new Date(), raw: { error: e.message } },
          },
        }
      );
      return res.status(500).json({ success: false, message: 'Retry failed', error: e.message });
    }
  } catch (e) {
    console.error('Admin shipment retry error:', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Admin: cancel shipment before pickup
router.post('/shipments/:shipmentId/cancel', authenticateAny, adminOnly, async (req, res) => {
  try {
    const { shipmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(shipmentId)) {
      return res.status(400).json({ success: false, message: 'Invalid shipmentId' });
    }

    const shipment = await Shipment.findById(shipmentId);
    if (!shipment) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    // State machine: allow cancel from non-terminal states
    try {
      validateTransition('shipment', shipment.status, 'cancelled');
    } catch (e) {
      return res.status(400).json({ success: false, message: e.message });
    }

    // Cancel at Shiprocket first when the shipment exists there — do NOT mark
    // cancelled locally if the provider rejects the cancellation.
    const { isShiprocketConfigured, cancelShipmentsByAwb, cancelShiprocketOrders } = require('../services/shiprocket.service');
    let providerResult = null;
    if (isShiprocketConfigured() && (shipment.awbNumber || shipment.shiprocketOrderId)) {
      try {
        if (shipment.awbNumber) {
          providerResult = await cancelShipmentsByAwb({ awbs: [shipment.awbNumber] });
        } else {
          providerResult = await cancelShiprocketOrders({ ids: [shipment.shiprocketOrderId] });
        }
      } catch (e) {
        console.error('Shiprocket cancel failed for shipment', shipment._id, e?.response?.data || e.message);
        return res.status(502).json({
          success: false,
          message: 'Shiprocket cancellation failed — shipment was NOT marked cancelled',
          error: e?.response?.data?.message || e.message,
        });
      }
    }

    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: { status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() },
        $push: {
          eventHistory: { status: 'cancelled', at: new Date(), source: 'admin', raw: providerResult || { localOnly: true } },
        },
      }
    );

    // Update order to cancelled if needed
    const order = await Order.findById(shipment.order);
    if (order && ['new', 'processing'].includes(order.status)) {
      try {
        validateTransition('order', order.status, 'cancelled');
      } catch (_e) {
        // Log but proceed
      }
      await Order.updateOne(
        { _id: order._id },
        {
          $set: { status: 'cancelled' },
          $push: {
            statusHistory: { status: 'cancelled', at: new Date().toISOString(), source: 'admin' },
          },
        }
      );

      try {
        const updatedOrder = await Order.findById(order._id).populate('user');
        if (updatedOrder && updatedOrder.user) {
          const io = req.app.get('io');
          domainEvents.emit('order:cancelled', { user: updatedOrder.user, order: updatedOrder, by: 'admin', io });
        }
      } catch (e) {
        console.error('Admin cancel order domain event error:', e);
      }
    }

    return res.json({ success: true, message: 'Shipment cancelled' });
  } catch (e) {
    console.error('Admin shipment cancel error:', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Admin: sync AWB from Shiprocket
router.post('/shipments/:shipmentId/sync-awb', authenticateAny, adminOnly, async (req, res) => {
  try {
    const { shipmentId } = req.params;
    console.log('[AWB Sync] Request received for shipment:', shipmentId);
    
    if (!mongoose.Types.ObjectId.isValid(shipmentId)) {
      console.log('[AWB Sync] Invalid shipmentId:', shipmentId);
      return res.status(400).json({ success: false, message: 'Invalid shipmentId' });
    }

    const shipment = await Shipment.findById(shipmentId);
    if (!shipment) {
      return res.status(404).json({ success: false, message: 'Shipment not found' });
    }

    if (!shipment.shiprocketOrderId) {
      return res.status(400).json({ success: false, message: 'No Shiprocket order ID found for this shipment' });
    }

    const { syncShipmentAwbFromShiprocket } = require('../services/shiprocket.service');
    const awbData = await syncShipmentAwbFromShiprocket(shipment);

    // Update shipment with AWB details
    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: {
          awbNumber: awbData.awbNumber,
          courierName: awbData.courierName,
          trackingUrl: awbData.trackingUrl,
          updatedAt: new Date(),
        },
        $push: {
          eventHistory: { 
            status: 'awb_synced', 
            at: new Date(), 
            source: 'admin',
            raw: awbData 
          },
        },
      }
    );

    // Emit socket event to update admin
    const io = req.app.get('io');
    if (io) {
      io.to('admin').emit('shipment:tracking_updated', {
        id: String(shipment._id),
        orderId: String(shipment.order),
        awbNumber: awbData.awbNumber,
        courierName: awbData.courierName,
        trackingUrl: awbData.trackingUrl,
      });
    }

    return res.json({ 
      success: true, 
      message: 'AWB synced successfully', 
      data: awbData 
    });
  } catch (e) {
    console.error('Admin AWB sync error:', e);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to sync AWB', 
      error: e.message 
    });
  }
});

// Admin: mark order as manually delivered
router.post('/orders/:orderId/deliver', authenticateAny, adminOnly, async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid orderId' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // State machine: allow delivered from shipped/paid
    try {
      validateTransition('order', order.status, 'delivered');
    } catch (e) {
      return res.status(400).json({ success: false, message: e.message });
    }

    await Order.updateOne(
      { _id: order._id },
      {
        $set: { status: 'delivered' },
        $push: {
          statusHistory: { status: 'delivered', at: new Date().toISOString(), source: 'admin' },
        },
      }
    );

    try {
      const updatedOrder = await Order.findById(order._id).populate('user');
      if (updatedOrder && updatedOrder.user) {
        const io = req.app.get('io');
        domainEvents.emit('order:delivered', { user: updatedOrder.user, order: updatedOrder, io });
      }
    } catch (e) {
      console.error('Admin deliver order domain event error:', e);
    }

    return res.json({ success: true, message: 'Order marked as delivered' });
  } catch (e) {
    console.error('Admin order deliver error:', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Admin: trigger PhonePe refund
router.post('/payments/:paymentId/refund', authenticateAny, adminOnly, async (req, res) => {
  try {
    const { paymentId } = req.params;
    const { amount, reason } = req.body;
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Invalid paymentId' });
    }

    // Fail closed before any DB read or refund claim: disabled/unconfigured
    // PhonePe must reject immediately.
    if (!phonepeService.isPhonePeEnabled()) {
      return res.status(503).json({ success: false, message: 'PhonePe payments are disabled', code: 'PHONEPE_DISABLED' });
    }
    if (!phonepeService.isPhonePeConfigured()) {
      return res.status(503).json({ success: false, message: 'PhonePe is not configured', code: 'PHONEPE_NOT_CONFIGURED' });
    }

    const payment = await Payment.findById(paymentId);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    // Only completed payments can be refunded; track cumulative refunds.
    if (payment.status !== 'completed') {
      return res.status(400).json({ success: false, message: `Cannot refund payment in status '${payment.status}'` });
    }
    const refundAmount = Number(amount) || Number(payment.amount);
    const alreadyRefunded = Number(payment.metadata?.refundedAmount ?? 0) || 0;
    const remaining = Math.round((Number(payment.amount ?? 0) - alreadyRefunded) * 100) / 100;
    if (!Number.isFinite(refundAmount) || refundAmount <= 0 || refundAmount > remaining + 0.001) {
      return res.status(400).json({ success: false, message: `Invalid refund amount (remaining refundable: ${remaining})` });
    }

    // Atomic refund claim — prevents concurrent duplicate refunds.
    const claimStaleMs = 10 * 60 * 1000;
    const staleBefore = new Date(Date.now() - claimStaleMs).toISOString();
    const claimed = await Payment.findOneAndUpdate(
      {
        _id: payment._id,
        status: 'completed',
        $or: [
          { refundClaimAt: { $exists: false } },
          { refundClaimAt: null },
          { refundClaimAt: { $lt: staleBefore } },
        ],
      },
      { $set: { refundClaimAt: new Date().toISOString() } },
      { new: true },
    );
    if (!claimed) {
      return res.status(409).json({ success: false, message: 'A refund is already in progress for this payment' });
    }

    // Initiate PhonePe refund (PG v2 SDK)
    const { initiatePhonePeRefund } = require('../services/phonepeRefund');
    let refundResult;
    try {
      refundResult = await initiatePhonePeRefund({
        payment,
        amount: refundAmount,
        reason: reason || 'Admin refund',
      });
    } catch (e) {
      await Payment.updateOne({ _id: payment._id }, { $unset: { refundClaimAt: '' } });
      throw e;
    }

    const now = new Date().toISOString();
    const newRefundedTotal = Math.round((alreadyRefunded + refundAmount) * 100) / 100;
    const fullyRefunded = newRefundedTotal >= Number(payment.amount ?? 0) - 0.001;

    const paymentSet = {
      'metadata.refundedAmount': newRefundedTotal,
      updatedAt: new Date(),
    };
    if (fullyRefunded) {
      paymentSet.status = 'refunded';
      paymentSet.refundedAtIso = now;
    }
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: paymentSet,
        $unset: { refundClaimAt: '' },
        $push: {
          eventHistory: {
            $each: [{ provider: 'phonepe', event: 'refund_initiated', state: 'PENDING', at: now, raw: refundResult }],
            $slice: -200,
          },
        },
      }
    );

    // Note: Order.status enum has no 'refunded' value — refund state lives on
    // the Payment document; order fulfillment status is left unchanged.

    // Emit Socket.IO events
    const io = req.app.get('io');
    if (io) {
      const userId = payment.user ? String(payment.user) : '';
      const payload = {
        id: String(payment._id),
        provider: 'phonepe',
        providerOrderId: payment.providerOrderId,
        status: 'refunded',
        amount: Number(amount) || Number(payment.amount),
        currency: payment.currency || 'INR',
        refundedAt: now,
        refundResult,
      };
      io.to('admin').emit('payment:status_changed', payload);
      if (userId) {
        io.to(`user:${userId}`).emit('payment:status_changed', payload);
        io.to(`user_${userId}`).emit('payment:status_changed', payload);
      }
    }

    return res.json({ success: true, message: 'Refund initiated', data: refundResult });
  } catch (e) {
    console.error('Admin refund error:', e);
    return res.status(500).json({ success: false, message: 'Server error', error: e.message });
  }
});

module.exports = router;
