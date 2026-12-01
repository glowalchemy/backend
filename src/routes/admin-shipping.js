const express = require('express');
const mongoose = require('mongoose');
const { authenticateAny } = require('../middleware/authAny');
const { Order } = require('../models/order');
const { Shipment } = require('../models/shipment');
const { ProductModel } = require('../models/product');
const {
  isShiprocketEnabled,
  getServiceability,
  getPickupPincode,
  normalizePincode,
  generateAwb,
  schedulePickup,
  generateLabel,
  generateManifest,
  printManifest,
  cancelShipmentsByAwb,
  cancelShiprocketOrders,
  createReturnOrder,
  buildPackageInfo,
  getPickupLocation,
  syncShipmentAwbFromShiprocket,
} = require('../services/shiprocket.service');
const { ensureShipmentForOrder, toShiprocketPaymentMethod } = require('../services/shipmentLifecycle');
const { syncShipmentByShiprocketId } = require('../services/shiprocketApi');
const { normalizeShiprocketStatus, isForwardOrEqual } = require('../services/shiprocketStatus');

const router = express.Router();

function adminOnly(req, res, next) {
  if (!req.admin) {
    return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
  }
  next();
}

function shiprocketGuard(res) {
  if (!isShiprocketEnabled()) {
    res.status(503).json({
      success: false,
      code: 'SHIPROCKET_NOT_CONFIGURED',
      message: 'Shiprocket is not configured on the server (missing credentials or pickup location).',
    });
    return false;
  }
  return true;
}

async function loadOrderWithShipment(orderId) {
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) return { order: null, shipment: null };
  const order = await Order.findById(orderId);
  if (!order) return { order: null, shipment: null };
  const shipment = await Shipment.findOne({ order: order._id });
  return { order, shipment };
}

// Estimate package info for an order (weight/dims from products).
async function packageInfoForOrder(order) {
  try {
    return await buildPackageInfo(order);
  } catch (e) {
    return { error: e };
  }
}

// ============ Serviceability / couriers ============

// GET /api/admin/shipping/orders/:orderId/serviceability?cod=0|1
router.get('/orders/:orderId/serviceability', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const { order, shipment } = await loadOrderWithShipment(req.params.orderId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    const deliveryPincode = normalizePincode(order.address?.postalCode || order.address?.pincode);
    const pickupPincode = getPickupPincode();
    if (!pickupPincode) {
      return res.status(503).json({ success: false, message: 'SHIPROCKET_PICKUP_PINCODE is not configured' });
    }
    if (!deliveryPincode) {
      return res.status(422).json({ success: false, message: 'Order has no valid delivery pincode' });
    }

    const cod = String(req.query.cod ?? '0') === '1';
    const pkg = await packageInfoForOrder(order);
    if (pkg.error) {
      return res.status(422).json({ success: false, message: pkg.error.message, missing: pkg.error.missing });
    }

    const data = await getServiceability({
      pickupPincode,
      deliveryPincode,
      weight: pkg.weight,
      cod,
      length: pkg.length,
      breadth: pkg.breadth,
      height: pkg.height,
      declaredValue: pkg.declaredValue,
    });

    const couriers = Array.isArray(data?.data?.available_courier_companies)
      ? data.data.available_courier_companies
      : [];

    res.json({
      success: true,
      data: {
        serviceable: couriers.length > 0,
        pickupPincode,
        deliveryPincode,
        cod,
        weight: pkg.weight,
        courierCount: couriers.length,
        couriers: couriers.slice(0, 20).map((c) => ({
          courierId: c.courier_company_id,
          name: c.courier_name,
          rate: c.rate,
          freightCharge: c.freight_charge,
          codCharges: c.cod_charges,
          cod: c.cod,
          estimatedDeliveryDays: c.estimated_delivery_days,
          etd: c.etd,
          rating: c.rating,
          blocked: c.blocked,
        })),
        shipment,
      },
    });
  } catch (e) {
    console.error('[Admin Shipping] serviceability error:', e?.response?.data || e.message);
    res.status(e?.response?.status === 404 ? 404 : 502).json({
      success: false,
      message: 'Failed to fetch courier serviceability',
      detail: e?.response?.data?.message || e.message,
    });
  }
});

// ============ Shipment creation ============

// POST /api/admin/shipping/orders/:orderId/shipments
// Creates the Shiprocket shipment idempotently (skips if one exists).
router.post('/orders/:orderId/shipments', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const { order } = await loadOrderWithShipment(req.params.orderId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    // Prepaid orders must have a verified successful payment before shipment.
    const pm = toShiprocketPaymentMethod(order);
    if (pm === 'Prepaid') {
      const { Payment } = require('../models/payment');
      const paid = await Payment.findOne({ order: order._id, status: 'completed' }).select('_id').lean();
      if (!paid && !['paid', 'paid_but_shipment_failed', 'shipped', 'delivered'].includes(order.status)) {
        return res.status(409).json({
          success: false,
          message: 'Prepaid order has no verified successful payment; shipment creation blocked',
        });
      }
    }

    const result = await ensureShipmentForOrder(order, {
      paymentMethod: pm,
      courierId: req.body?.courierId,
      autoAssignAwb: req.body?.autoAssignAwb,
      schedulePickup: req.body?.schedulePickup,
    });

    if (result.skipped) {
      return res.json({ success: true, created: false, message: 'Shipment already exists', data: { shipment: result.shipment } });
    }
    if (!result.ok) {
      return res.status(result.error?.statusCode || 502).json({
        success: false,
        message: result.error?.message || 'Shipment creation failed',
        code: result.error?.code,
        missing: result.error?.missing,
      });
    }

    res.status(201).json({ success: true, created: true, data: { shipment: result.shipment, shiprocket: result.result } });
  } catch (e) {
    console.error('[Admin Shipping] create shipment error:', e?.response?.data || e.message);
    res.status(500).json({ success: false, message: 'Failed to create shipment' });
  }
});

// GET /api/admin/shipping/orders/:orderId/shipments
router.get('/orders/:orderId/shipments', authenticateAny, adminOnly, async (req, res) => {
  try {
    const shipments = await Shipment.find({ order: req.params.orderId }).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: shipments });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Failed to load shipments' });
  }
});

// ============ Shipment operations ============

async function loadShipmentOr404(req, res) {
  const id = String(req.params.shipmentId || '');
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, message: 'Invalid shipmentId' });
    return null;
  }
  const shipment = await Shipment.findById(id);
  if (!shipment) {
    res.status(404).json({ success: false, message: 'Shipment not found' });
    return null;
  }
  return shipment;
}

function requireShiprocketIds(shipment, res) {
  if (!shipment.shiprocketShipmentId && !shipment.shiprocketOrderId && !shipment.awbNumber) {
    res.status(409).json({ success: false, message: 'Shipment has no Shiprocket reference yet' });
    return false;
  }
  return true;
}

// POST /api/admin/shipping/shipments/:shipmentId/assign-awb  { courierId? }
router.post('/shipments/:shipmentId/assign-awb', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;
    if (!['new', 'processing', 'failed', 'creating'].includes(shipment.status)) {
      return res.status(409).json({ success: false, message: `Cannot assign AWB from status ${shipment.status}` });
    }
    if (!shipment.shiprocketShipmentId) {
      return res.status(409).json({ success: false, message: 'No Shiprocket shipment id — create the shipment first' });
    }

    const courierId = Number(req.body?.courierId) || Number(process.env.SHIPROCKET_DEFAULT_COURIER_ID);
    if (!Number.isFinite(courierId) || courierId <= 0) {
      return res.status(400).json({ success: false, message: 'A valid courierId is required' });
    }

    const data = await generateAwb({ shipmentId: shipment.shiprocketShipmentId, courierId });
    const awb = data?.awb_code || data?.response?.awb_code || '';
    const courierName = data?.courier_name || data?.response?.courier_name || '';
    if (!awb) {
      return res.status(502).json({ success: false, message: 'Shiprocket did not return an AWB', detail: data });
    }

    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: {
          awbNumber: String(awb),
          courierName: String(courierName || shipment.courierName || ''),
          courierId,
          updatedAt: new Date(),
        },
        $push: { eventHistory: { status: 'awb_assigned', at: new Date(), raw: data } },
      }
    );

    return res.json({ success: true, data: { awbNumber: String(awb), courierName: String(courierName || ''), courierId } });
  } catch (e) {
    console.error('[Admin Shipping] assign-awb error:', e?.response?.data || e.message);
    return res.status(e?.response?.status === 400 ? 400 : 502).json({
      success: false,
      message: 'AWB assignment failed',
      detail: e?.response?.data?.message || e.message,
    });
  }
});

// POST /api/admin/shipping/shipments/:shipmentId/pickup
router.post('/shipments/:shipmentId/pickup', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;
    if (!shipment.awbNumber && !shipment.shiprocketShipmentId) {
      return res.status(409).json({ success: false, message: 'AWB/shipment not ready for pickup' });
    }
    if (!shipment.shiprocketShipmentId) {
      return res.status(409).json({ success: false, message: 'No Shiprocket shipment id' });
    }

    const data = await schedulePickup({ shipmentId: shipment.shiprocketShipmentId });
    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: { status: shipment.status === 'new' ? 'processing' : shipment.status, updatedAt: new Date() },
        $push: { eventHistory: { status: 'pickup_scheduled', at: new Date(), raw: data } },
      }
    );

    return res.json({ success: true, data });
  } catch (e) {
    console.error('[Admin Shipping] pickup error:', e?.response?.data || e.message);
    return res.status(502).json({ success: false, message: 'Pickup scheduling failed', detail: e?.response?.data?.message || e.message });
  }
});

// GET /api/admin/shipping/shipments/:shipmentId/label
router.get('/shipments/:shipmentId/label', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;
    if (!shipment.shiprocketShipmentId) {
      return res.status(409).json({ success: false, message: 'No Shiprocket shipment id' });
    }
    if (!shipment.awbNumber) {
      return res.status(409).json({ success: false, message: 'AWB must be assigned before generating a label' });
    }

    const data = await generateLabel({ shipmentId: shipment.shiprocketShipmentId });
    return res.json({ success: true, data });
  } catch (e) {
    console.error('[Admin Shipping] label error:', e?.response?.data || e.message);
    return res.status(502).json({ success: false, message: 'Label generation failed', detail: e?.response?.data?.message || e.message });
  }
});

// GET /api/admin/shipping/shipments/:shipmentId/manifest
router.get('/shipments/:shipmentId/manifest', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;
    if (!shipment.shiprocketShipmentId) {
      return res.status(409).json({ success: false, message: 'No Shiprocket shipment id' });
    }

    const gen = await generateManifest({ shipmentId: shipment.shiprocketShipmentId });
    // manifests/print needs Shiprocket order ids
    let print = null;
    if (shipment.shiprocketOrderId) {
      try {
        print = await printManifest({ orderIds: [shipment.shiprocketOrderId] });
      } catch (e) {
        console.warn('[Admin Shipping] manifest print failed:', e?.response?.data || e.message);
      }
    }

    return res.json({ success: true, data: { generate: gen, print } });
  } catch (e) {
    console.error('[Admin Shipping] manifest error:', e?.response?.data || e.message);
    return res.status(502).json({ success: false, message: 'Manifest generation failed', detail: e?.response?.data?.message || e.message });
  }
});

// GET /api/admin/shipping/shipments/:shipmentId/track — fresh tracking pull
router.get('/shipments/:shipmentId/track', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;

    const result = await syncShipmentByShiprocketId({
      awbNumber: shipment.awbNumber,
      shiprocketOrderId: shipment.shiprocketOrderId,
      shiprocketShipmentId: shipment.shiprocketShipmentId,
    });

    if (!result) {
      return res.status(502).json({ success: false, message: 'No tracking data returned by Shiprocket' });
    }

    // Apply forward-only status update locally (same rules as the webhook).
    const nextStatus = result.status;
    if (nextStatus) {
      const cur = String(shipment.status || 'new');
      const terminal = ['delivered', 'cancelled', 'returned'].includes(cur);
      if (!terminal && nextStatus !== cur && isForwardOrEqual(cur, nextStatus)) {
        const set = {
          status: nextStatus,
          shiprocketRawStatus: String(result.adminStatus || ''),
          lastSyncAt: new Date(),
          updatedAt: new Date(),
        };
        if (nextStatus === 'shipped') set.shippedAt = new Date();
        if (nextStatus === 'delivered') set.deliveredAt = new Date();
        if (nextStatus === 'cancelled') set.cancelledAt = new Date();
        if (nextStatus === 'returned') set.returnedAt = new Date();
        if (result.awbDiscovered && !shipment.awbNumber) set.awbNumber = String(result.awbDiscovered);

        await Shipment.updateOne({ _id: shipment._id }, {
          $set: set,
          $push: { eventHistory: { status: nextStatus, at: new Date(), raw: { source: 'admin_track', adminStatus: result.adminStatus } } },
        });
      }
    }

    const fresh = await Shipment.findById(shipment._id).lean();
    return res.json({
      success: true,
      data: {
        shipment: fresh,
        remoteStatus: result.status,
        remoteAdminStatus: result.adminStatus,
        trackingData: result.trackingData,
      },
    });
  } catch (e) {
    console.error('[Admin Shipping] track error:', e?.response?.data || e.message);
    return res.status(502).json({ success: false, message: 'Tracking sync failed', detail: e?.response?.data || e.message });
  }
});

// POST /api/admin/shipping/shipments/:shipmentId/cancel — cancel at Shiprocket then locally
router.post('/shipments/:shipmentId/cancel', authenticateAny, adminOnly, async (req, res) => {
  try {
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;
    if (['delivered', 'cancelled', 'returned'].includes(shipment.status)) {
      return res.status(409).json({ success: false, message: `Shipment already ${shipment.status}` });
    }

    let providerResult = null;
    if (isShiprocketEnabled() && (shipment.shiprocketOrderId || shipment.awbNumber)) {
      try {
        if (shipment.awbNumber) {
          providerResult = await cancelShipmentsByAwb({ awbs: [shipment.awbNumber] });
        } else {
          providerResult = await cancelShiprocketOrders({ ids: [shipment.shiprocketOrderId] });
        }
      } catch (e) {
        console.error('[Admin Shipping] provider cancel failed:', e?.response?.data || e.message);
        return res.status(502).json({
          success: false,
          message: 'Shiprocket cancellation failed — local shipment NOT marked cancelled',
          detail: e?.response?.data?.message || e.message,
        });
      }
    }

    const now = new Date();
    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: { status: 'cancelled', cancelledAt: now, updatedAt: now },
        $push: { eventHistory: { status: 'cancelled', at: now, source: 'admin', raw: providerResult || { localOnly: true } } },
      }
    );

    // Cancel the order if it is still in a pre-shipment state.
    const order = await Order.findById(shipment.order);
    if (order && ['new', 'processing', 'paid', 'paid_but_shipment_failed'].includes(order.status)) {
      await Order.updateOne(
        { _id: order._id },
        {
          $set: { status: 'cancelled', [`statusTimestamps.cancelled`]: now.toISOString() },
          $push: { statusHistory: { status: 'cancelled', at: now.toISOString(), source: 'admin' } },
        }
      );
    }

    return res.json({ success: true, message: 'Shipment cancelled' });
  } catch (e) {
    console.error('[Admin Shipping] cancel error:', e);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

// POST /api/admin/shipping/orders/:orderId/return — create a Shiprocket return order
router.post('/orders/:orderId/return', authenticateAny, adminOnly, async (req, res) => {
  try {
    if (!shiprocketGuard(res)) return;
    const { order, shipment } = await loadOrderWithShipment(req.params.orderId);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!shipment || !shipment.awbNumber) {
      return res.status(409).json({ success: false, message: 'No shipped shipment found for this order' });
    }

    const pkg = await packageInfoForOrder(order);
    if (pkg.error) {
      return res.status(422).json({ success: false, message: pkg.error.message, missing: pkg.error.missing });
    }

    // pickup_* = customer address (package picked up from customer)
    // shipping_* = our warehouse (configured via env)
    const wh = {
      name: String(process.env.SHIPROCKET_WAREHOUSE_NAME || 'GlowAlchemy').trim(),
      address: String(process.env.SHIPROCKET_WAREHOUSE_ADDRESS || '').trim(),
      address2: String(process.env.SHIPROCKET_WAREHOUSE_ADDRESS2 || '').trim(),
      city: String(process.env.SHIPROCKET_WAREHOUSE_CITY || '').trim(),
      state: String(process.env.SHIPROCKET_WAREHOUSE_STATE || '').trim(),
      pincode: normalizePincode(process.env.SHIPROCKET_WAREHOUSE_PINCODE || ''),
      country: String(process.env.SHIPROCKET_WAREHOUSE_COUNTRY || 'India').trim(),
      email: String(process.env.SHIPROCKET_WAREHOUSE_EMAIL || '').trim(),
      phone: String(process.env.SHIPROCKET_WAREHOUSE_PHONE || '').trim(),
    };
    if (!wh.address || !wh.city || !wh.state || !wh.pincode || !wh.phone) {
      return res.status(503).json({
        success: false,
        code: 'SHIPROCKET_NOT_CONFIGURED',
        message: 'Return address is not configured. Set SHIPROCKET_WAREHOUSE_* env variables.',
      });
    }

    const cust = order.customer || {};
    const addr = order.address || {};
    const custPincode = normalizePincode(addr.postalCode || addr.pincode);
    if (!custPincode) {
      return res.status(422).json({ success: false, message: 'Order has no valid customer pincode' });
    }

    const returnOrderId = `RET-${order.orderNumber}`.slice(0, 50);
    const payload = {
      order_id: returnOrderId,
      order_date: new Date().toISOString().split('T')[0],
      pickup_location: getPickupLocation() || undefined,
      pickup_customer_name: String(cust.name || 'Customer'),
      pickup_address: String(addr.line1 || ''),
      pickup_address_2: String(addr.line2 || ''),
      pickup_city: String(addr.city || ''),
      pickup_state: String(addr.state || ''),
      pickup_country: String(addr.country || 'India'),
      pickup_pincode: custPincode,
      pickup_email: String(cust.email || ''),
      pickup_phone: String(cust.phone || ''),
      shipping_customer_name: wh.name,
      shipping_address: wh.address,
      shipping_address_2: wh.address2,
      shipping_city: wh.city,
      shipping_state: wh.state,
      shipping_country: wh.country,
      shipping_pincode: wh.pincode,
      shipping_email: wh.email,
      shipping_phone: wh.phone,
      order_items: (order.items || []).map((it, idx) => ({
        name: String(it?.name || `Item-${idx + 1}`),
        sku: String(it?.sku || it?.productId || `SKU-${idx + 1}`),
        units: Number(it?.quantity || 1),
        selling_price: Math.max(1, Number(it?.price || 0)),
      })),
      payment_method: 'Prepaid',
      sub_total: Number(order.subtotal || 0),
      weight: pkg.weight,
      length: pkg.length,
      breadth: pkg.breadth,
      height: pkg.height,
    };

    const data = await createReturnOrder(payload);
    const retAwb = data?.awb_code || data?.data?.awb_code || '';

    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: {
          ...(retAwb ? { returnAwbNumber: String(retAwb) } : {}),
          updatedAt: new Date(),
        },
        $push: {
          eventHistory: {
            status: 'return_created',
            at: new Date(),
            raw: { returnOrderId, shiprocket: data },
          },
        },
      }
    );

    return res.json({ success: true, data: { returnOrderId, shiprocket: data } });
  } catch (e) {
    console.error('[Admin Shipping] return error:', e?.response?.data || e.message);
    return res.status(e?.response?.status === 422 ? 422 : 502).json({
      success: false,
      message: 'Return order creation failed',
      detail: e?.response?.data?.message || e.message,
    });
  }
});

// POST /api/admin/shipping/shipments/:shipmentId/sync-awb — re-export of the
// existing adminOverrides endpoint behaviour for a single router surface.
router.post('/shipments/:shipmentId/sync-awb', authenticateAny, adminOnly, async (req, res) => {
  try {
    const shipment = await loadShipmentOr404(req, res);
    if (!shipment) return;
    if (!shipment.shiprocketOrderId) {
      return res.status(400).json({ success: false, message: 'No Shiprocket order ID found for this shipment' });
    }
    const awbData = await syncShipmentAwbFromShiprocket(shipment);
    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: {
          awbNumber: awbData.awbNumber,
          courierName: awbData.courierName,
          trackingUrl: awbData.trackingUrl,
          updatedAt: new Date(),
        },
        $push: { eventHistory: { status: 'awb_synced', at: new Date(), source: 'admin', raw: awbData } },
      }
    );
    return res.json({ success: true, message: 'AWB synced successfully', data: awbData });
  } catch (e) {
    console.error('[Admin Shipping] sync-awb error:', e);
    return res.status(500).json({ success: false, message: 'Failed to sync AWB', error: e.message });
  }
});

module.exports = router;
