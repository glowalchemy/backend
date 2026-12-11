const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');

const { UserModel } = require('../models/user');
const { AdminModel } = require('../models/admin');
const { ProductModel } = require('../models/product');
const jwt = require('jsonwebtoken');
const { getOrCreateContentSettings } = require('../models/contentSettings');
const domainEvents = require('../services/domainEvents');
const { validateTransition } = require('../middleware/stateMachine');
const { calculateOrderTotals, roundMoney } = require('../services/shippingCalculator');
const { resolveAssetUrl } = require('../config/storage');
const {
  extractProductGalleryUrls,
  extractProductPrimaryImage,
  resolveItemImage,
} = require('../services/productImage');
const {
  validateOrderItems,
  reserveStockForItems,
  rollbackReservedStock,
  restoreStockForCancelledOrderOnce,
} = require('../services/orderInventory');

const router = express.Router();

const JWT_SECRET = require('../config').jwtSecret;

function normalizeStatus(raw) {
  const base = String(raw ?? '').trim().toLowerCase();
  const key = base.replace(/\s+/g, '_');
  const map = {
    order_placed: 'new',
    placed: 'new',
    pending: 'new',
    new: 'new',
    confirmed: 'processing',
    packed: 'processing',
    processing: 'processing',
    paid: 'new',
    in_transit: 'shipped',
    dispatched: 'shipped',
    dispatch: 'shipped',
    out_for_delivery: 'shipped',
    shipped: 'shipped',
    completed: 'delivered',
    complete: 'delivered',
    delivered: 'delivered',
    canceled: 'cancelled',
    cancelled: 'cancelled',
    refunded: 'cancelled',
    refund: 'cancelled',
    returned: 'cancelled',
    return_requested: 'cancelled',
  };
  return map[key] || key || 'new';
}

async function adjustStockForOrderOnce(db, orderId, items) {
  const nowIso = new Date().toISOString();
  const ordersCollection = db.collection('orders');
  const lock = await ordersCollection.findOneAndUpdate(
    { _id: orderId, stockAdjustedAt: { $exists: false } },
    { $set: { stockAdjustedAt: nowIso } },
    { returnDocument: 'before' },
  );

  if (!lock || !lock.value) return;

  const itemsArr = Array.isArray(items) ? items : [];
  for (const it of itemsArr) {
    const productId = String(it?.productId || '').trim();
    const qty = Math.max(0, Number(it?.quantity ?? 0) || 0);
    if (!productId || qty <= 0) continue;
    if (!mongoose.Types.ObjectId.isValid(productId)) continue;
    // eslint-disable-next-line no-await-in-loop
    const upd = await ProductModel.updateOne(
      { _id: new mongoose.Types.ObjectId(productId), stock: { $gte: qty } },
      { $inc: { stock: -qty } },
    );
    if (!upd?.matchedCount) {
      console.warn(`Insufficient stock for product ${productId}. qty=${qty}`);
    }
  }
}

router.post('/cod', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'user') {
      return res.status(403).json({ success: false, message: 'Access denied: User token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const settings = await getOrCreateContentSettings();
    if (settings && settings.enableCod === false) {
      return res.status(400).json({ success: false, message: 'Cash on Delivery is currently disabled' });
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      return res.status(400).json({ success: false, message: 'Order items are required' });
    }

    // Idempotency: a double submit (double click, client retry after a timeout)
    // must not create a second order or a second Shiprocket shipment.
    const customer = req.body?.customer && typeof req.body.customer === 'object' ? req.body.customer : {};
    const address = req.body?.address && typeof req.body.address === 'object' ? req.body.address : {};

    const clientRequestId = String(req.body?.clientRequestId || '').trim().slice(0, 100);
    const clientRequestHash = clientRequestId
      ? crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              items: items.map((it) => ({
                productId: String(it?.productId || '').trim(),
                quantity: Number(it?.quantity ?? 0),
                size: String(it?.selectedSize || it?.size || ''),
                color: String(it?.selectedColor || it?.color || ''),
              })),
              postalCode: String(address?.postalCode || '').trim(),
              line1: String(address?.line1 || '').trim(),
              paymentMethod: 'cod',
            }),
          )
          .digest('hex')
      : '';

    if (clientRequestId) {
      const existing = await db.collection('orders').findOne({
        user: new mongoose.Types.ObjectId(auth.userId),
        clientRequestId,
      });
      if (existing) {
        if (existing.clientRequestHash && existing.clientRequestHash !== clientRequestHash) {
          return res.status(409).json({
            success: false,
            message: 'Idempotency key already used for a different order payload',
          });
        }
        return res.json({
          success: true,
          duplicate: true,
          id: String(existing._id),
          orderNumber: existing.orderNumber,
        });
      }
    }

    const validation = await validateOrderItems(items, { isCod: true });
    if (!validation.ok) {
      return res.status(validation.statusCode || 400).json({
        success: false,
        message: validation.message,
      });
    }
    const { productById } = validation;

    // Server-side calculation of order totals using shared utility
    const { subtotal, shipping, codCharge, tax, total, items: enrichedItems } = calculateOrderTotals(
      items,
      productById,
      { isCod: true, taxRate: 0.18 }
    );

    const reservation = await reserveStockForItems(items);
    if (!reservation.ok) {
      return res.status(reservation.statusCode || 409).json({
        success: false,
        message: reservation.message || 'Insufficient stock',
      });
    }

    const nowIso = new Date().toISOString();
    const part = Math.random().toString(16).slice(2, 8).toUpperCase();
    const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${part}`;

    let insert;
    try {
      insert = await db.collection('orders').insertOne({
        user: new mongoose.Types.ObjectId(auth.userId),
        orderNumber,
        ...(clientRequestId ? { clientRequestId, clientRequestHash } : {}),
        status: 'new',
        createdAt: new Date(nowIso),
        updatedAt: new Date(nowIso),
        currency: String(req.body?.currency || 'INR'),
        subtotal,
        shipping,
        tax,
        codCharge,
        total,
        paymentMethod: 'cod',
        items: enrichedItems,
        customer: {
          name: String(customer?.name || ''),
          email: String(customer?.email || '').toLowerCase(),
          phone: String(customer?.phone || ''),
        },
        address: {
          line1: String(address?.line1 || ''),
          line2: String(address?.line2 || ''),
          city: String(address?.city || ''),
          state: String(address?.state || ''),
          postalCode: String(address?.postalCode || ''),
          country: String(address?.country || 'India'),
        },
        createdAtIso: nowIso,
        stockAdjustedAt: nowIso,
        statusHistory: [{ status: 'new', at: nowIso, source: 'cod' }],
        statusTimestamps: { new: nowIso },
      });
    } catch (insertErr) {
      await rollbackReservedStock(reservation.reserved);
      throw insertErr;
    }

    // Create Shiprocket shipment for COD orders only when automatic
    // fulfillment is enabled (SHIPROCKET_AUTO_CREATE_SHIPMENT=true).
    // Default is manual mode: an admin creates the shipment explicitly.
    const { isAutoShipmentCreationEnabled } = require('../services/shiprocket.service');
    if (isAutoShipmentCreationEnabled()) try {
      const { Order } = require('../models/order');
      const { ensureShipmentForOrder } = require('../services/shipmentLifecycle');

      const insertedOrder = await Order.findById(insert.insertedId);
      if (insertedOrder) {
        const result = await ensureShipmentForOrder(insertedOrder, { paymentMethod: 'COD' });
        if (!result.ok) {
          throw result.error || new Error('Shiprocket shipment creation failed');
        }
      }
    } catch (e) {
      console.error('[SHIPROCKET ERROR] COD shipment creation failed:', {
        message: e?.message,
        code: e?.code,
        raw: e?.raw,
        status: e?.statusCode,
        orderId: String(insert.insertedId),
        orderNumber,
        env: {
          hasEmail: !!process.env.SHIPROCKET_EMAIL,
          hasPassword: !!process.env.SHIPROCKET_PASSWORD,
          pickupLocation: process.env.SHIPROCKET_PICKUP_LOCATION,
        }
      });
      // Mark order as processing (don't show failed status to user)
      try {
        const { Order } = require('../models/order');
        await Order.updateOne(
          { _id: insert.insertedId },
          {
            $set: { status: 'processing' },
            $push: {
              statusHistory: { status: 'processing', at: nowIso, source: 'cod', note: 'shiprocket_pending' },
            },
          }
        );
      } catch (e2) {
        console.error('Failed to record Shiprocket COD failure:', e2);
      }
    }

    // Stock was already atomically reserved prior to insertOne (stockAdjustedAt set).

    const io = req.app.get('io');
    if (io) {
      io.to('admin').emit('order:status_changed', {
        id: String(insert.insertedId),
        orderNumber,
        status: 'new',
        updatedAt: nowIso,
        source: 'cod',
      });

      try {
        const result = await getOrderStatusCounts(db, null);
        const payload = toStatsPayloadFromCounts(result.counts);
        payload.totalOrders = Number(result.totalOrders ?? 0) || 0;
        io.to('admin').emit('orders:counts', payload);
      } catch (_e) {
        // ignore
      }
    }

    try {
      const user = await UserModel.findById(auth.userId);
      const orderDoc = {
        _id: insert.insertedId,
        orderNumber,
        paymentMethod: 'cod',
        total,
        items: items.map((it) => ({
          name: String(it?.name || ''),
          quantity: Math.max(1, Number(it?.quantity ?? 1) || 1),
          price: Number(it?.price ?? 0) || 0,
        })),
        customer: {
          name: String(customer?.name || ''),
          email: String(customer?.email || '').toLowerCase(),
        },
      };
      domainEvents.emit('order:placed', { user, order: orderDoc, io });
    } catch (e) {
      console.error('COD order placed domain event error:', e);
    }

    return res.status(201).json({ success: true, id: String(insert.insertedId), orderNumber });
  } catch (error) {
    console.error('COD order create error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create COD order' });
  }
});

function emptyStatsPayload() {
  return {
    totalOrders: 0,
    newCount: 0,
    processingCount: 0,
    shippedCount: 0,
    deliveredCount: 0,
    returnedCount: 0,
    cancelledCount: 0,
  };
}

function toStatsPayloadFromCounts(countsByStatus) {
  const next = emptyStatsPayload();

  const safe = (k) => Number(countsByStatus?.[k] ?? 0) || 0;
  next.newCount = safe('new');
  next.processingCount = safe('processing');
  next.shippedCount = safe('shipped');
  next.deliveredCount = safe('delivered');
  next.returnedCount = safe('returned');
  next.cancelledCount = safe('cancelled');

  return next;
}

async function authenticateAny(req, res) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    res.status(401).json({ success: false, message: 'Access token required' });
    return null;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const type = decoded && decoded.type;
    const id = decoded && decoded.id;

    if (!id || (type !== 'admin' && type !== 'user')) {
      res.status(401).json({ success: false, message: 'Invalid or expired token' });
      return null;
    }

    if (type === 'admin') {
      const admin = await AdminModel.findById(id);
      if (!admin || !admin.active) {
        res.status(401).json({ success: false, message: 'Invalid or expired admin token' });
        return null;
      }
      return { type: 'admin', admin };
    }

    const user = await UserModel.findById(id);
    if (!user || !user.active) {
      res.status(401).json({ success: false, message: 'Invalid or expired user token' });
      return null;
    }
    return { type: 'user', user, userId: String(user._id), email: String(user.email || '').toLowerCase() };
  } catch (_e) {
    res.status(401).json({ success: false, message: 'Invalid or expired token' });
    return null;
  }
}

function toOrderRow(doc) {
  const itemsArr = Array.isArray(doc.items) ? doc.items : [];
  const itemsCount = itemsArr.reduce((sum, i) => sum + Number(i?.quantity ?? 0), 0);
  const shipment = doc.shipment || {};
  const payment = doc.payment || {};
  return {
    id: String(doc._id),
    orderNumber: doc.orderNumber || '',
    customer: doc?.customer?.name || '',
    email: doc?.customer?.email || '',
    total: Number(doc.total ?? 0),
    shipping: Number(doc.shipping ?? 0) || 0,
    items: itemsCount,
    date: doc.createdAtIso || (doc.createdAt ? new Date(doc.createdAt).toISOString() : ''),
    paymentMethod: String(doc.paymentMethod || payment?.paymentMethod || payment?.provider || 'unknown'),
    paymentMode: String(payment?.paymentMode || ''),
    payerVpa: String(payment?.metadata?.payerVpa || ''),
    transactionId: String(payment?.transactionId || ''),
    codCharge: Number(doc.codCharge ?? 0) || 0,
    status: normalizeStatus(doc.status),
    trackingNumber: String(shipment.awbNumber || ''),
    courierName: String(shipment.courierName || ''),
    trackingUrl: String(shipment.trackingUrl || ''),
    shipment: {
      id: shipment._id ? String(shipment._id) : null,
      shiprocketOrderId: shipment.shiprocketOrderId || '',
      awbNumber: shipment.awbNumber || '',
      courierName: shipment.courierName || '',
      status: shipment.status || '',
      trackingUrl: shipment.trackingUrl || '',
      estimatedDelivery: shipment.estimatedDelivery || null,
    },
  };
}

function normalizeOrderItemSnapshot(req, rawItem, product = null) {
  const item = rawItem && typeof rawItem === 'object' ? rawItem : {};

  const selectedSize = String(item.selectedSize ?? item.size ?? '').trim();
  const selectedColor = String(item.selectedColor ?? item.color ?? '').trim();

  const selectedImageRaw = String(item.selectedImage ?? '').trim();
  const legacyImageRaw = String(item.image ?? '').trim();
  const selectedImage = resolveItemImage(req, {
    itemImage: selectedImageRaw || legacyImageRaw,
    product,
    selectedColor,
  });

  return {
    productId: String(item.productId ?? ''),
    name: String(item.name ?? ''),
    price: Number(item.price ?? 0) || 0,
    quantity: Number(item.quantity ?? 0) || 0,
    selectedSize,
    selectedColor,
    selectedImage,
    shippingCharge: Number(item.shippingCharge ?? 0) || 0,
    isFlatShipping: Boolean(item.isFlatShipping),
  };
}

function computeOrderFinancials(doc, payment) {
  const pm = String(doc?.paymentMethod || payment?.paymentMethod || payment?.provider || '').trim().toLowerCase();
  const status = normalizeStatus(doc?.status);
  const productSubtotal = Number(doc?.subtotal ?? 0) || 0;
  const discount = Number(doc?.discount ?? 0) || 0;
  const gstAmount = Number(doc?.tax ?? 0) || 0;
  const shippingFee = Number(doc?.shipping ?? 0) || 0;
  const codFee = Number(doc?.codCharge ?? 0) || 0;
  const grandTotal = Number(doc?.total ?? 0) || 0;

  const isCodOrder = pm === 'cod';
  const isTerminalCancelled = ['cancelled', 'returned'].includes(status);
  const codCollectableAmount = isCodOrder && !isTerminalCancelled && doc?.codCollected !== true ? grandTotal : 0;

  let paymentCollectionStatus = 'pending';
  let paymentSettlementStatus = 'unsettled';
  if (isCodOrder) {
    paymentCollectionStatus = doc?.codCollected === true ? 'collected' : (isTerminalCancelled ? 'not_applicable' : 'pending_collection');
    paymentSettlementStatus = doc?.codSettled === true ? 'settled' : (isTerminalCancelled ? 'not_applicable' : 'pending_remittance');
  } else {
    const pStat = String(payment?.status || '').toLowerCase();
    paymentCollectionStatus = pStat === 'completed' ? 'collected' : (pStat || 'pending');
    paymentSettlementStatus = pStat === 'completed' ? 'settled' : 'unsettled';
  }

  return {
    productSubtotal,
    discount,
    gstAmount,
    shippingFee,
    codFee,
    grandTotal,
    codCollectableAmount,
    paymentCollectionStatus,
    paymentSettlementStatus,
  };
}

function emptyStatusCounts() {
  return {
    new: 0,
    processing: 0,
    shipped: 0,
    delivered: 0,
    returned: 0,
    cancelled: 0,
  };
}

function toAbsoluteUrl(req, url) {
  return resolveAssetUrl(req, url);
}

async function getProductsByIds(db, ids) {
  const objectIds = ids
    .filter((id) => mongoose.Types.ObjectId.isValid(String(id)))
    .map((id) => new mongoose.Types.ObjectId(String(id)));

  if (!objectIds.length) return new Map();

  const products = await db
    .collection('products')
    .find({ _id: { $in: objectIds } })
    .project({ name: 1, price: 1, image: 1, galleryImages: 1, images: 1, colorVariants: 1, management: 1, slug: 1 })
    .toArray();

  const map = new Map();
  for (const p of products) {
    map.set(String(p._id), p);
  }
  return map;
}

async function getOrderStatusCounts(db, matchStage) {
  const pipeline = [];
  if (matchStage) pipeline.push({ $match: matchStage });
  pipeline.push({ $group: { _id: { $ifNull: ['$status', 'new'] }, count: { $sum: 1 } } });

  const rows = await db.collection('orders').aggregate(pipeline).toArray();
  const counts = emptyStatusCounts();
  let totalOrders = 0;

  for (const row of rows) {
    const key = normalizeStatus(row?._id);
    const value = Number(row?.count ?? 0);
    if (!key) continue;
    totalOrders += value;
    if (Object.prototype.hasOwnProperty.call(counts, key)) {
      counts[key] = (Number(counts[key] ?? 0) || 0) + value;
    }
  }

  return { counts, totalOrders };
}

function visibleOrdersMatch() {
  // Hide online-payment initiated orders that never got paid.
  // Keep COD orders visible even if status is still "new".
  return {
    $or: [
      { paymentMethod: { $in: ['cod', 'COD'] } },
      { status: { $ne: 'new' } },
    ],
  };
}

// GET /api/orders (used by admin UI)
router.get('/', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const status = String(req.query?.status ?? '').trim();
    const search = String(req.query?.search ?? '').trim();
    const page = Math.max(1, Number(req.query?.page ?? 1) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query?.limit ?? 50) || 50));

    const filter = { $and: [visibleOrdersMatch()] };
    if (status && status !== 'all') {
      filter.$and.push({ status });
    }
    if (search) {
      filter.$and.push({
        $or: [
          { orderNumber: { $regex: search, $options: 'i' } },
          { 'customer.name': { $regex: search, $options: 'i' } },
          { 'customer.email': { $regex: search, $options: 'i' } },
        ],
      });
    }

    const pipeline = [
      { $match: filter },
      {
        $lookup: {
          from: 'payments',
          let: { oid: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$order', '$$oid'] } } },
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: 1 },
          ],
          as: 'payment',
        },
      },
      { $unwind: { path: '$payment', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'shipments',
          localField: '_id',
          foreignField: 'order',
          as: 'shipment',
        },
      },
      { $unwind: { path: '$shipment', preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
    ];

    const docs = await db.collection('orders').aggregate(pipeline).toArray();

    // Get all product IDs from orders to fetch fresh product data
    const allProductIds = docs.flatMap(doc =>
      Array.isArray(doc.items)
        ? doc.items.map(it => String(it?.productId || '')).filter(id => id && mongoose.Types.ObjectId.isValid(id))
        : []
    );
    const uniqueProductIds = [...new Set(allProductIds)];

    // Fetch fresh product data with shipping charges
    const freshProducts = uniqueProductIds.length > 0
      ? await db.collection('products')
          .find({ _id: { $in: uniqueProductIds.map(id => new mongoose.Types.ObjectId(id)) } })
          .project({ shippingCharge: 1, freeShipping: 1, weight: 1, dimensions: 1, management: 1 })
          .toArray()
      : [];
    const freshProductById = new Map(freshProducts.map(p => [String(p._id), p]));

    // Helper to get custom shipping from fresh product data
    const getFreshCustomShipping = (productId) => {
      const p = freshProductById.get(productId);
      if (!p) return 0;
      const topLevelCharge = Number(p?.shippingCharge ?? 0);
      if (topLevelCharge > 0) return topLevelCharge;
      const mgmtCharge = Number(p?.management?.shipping?.shippingCharge ?? 0);
      if (mgmtCharge > 0) return mgmtCharge;
      return 0;
    };

    res.json({
      success: true,
      data: docs.map(doc => {
        // Recalculate shipping from fresh product data
        const itemsArr = Array.isArray(doc.items) ? doc.items : [];
        const processedProductIds = new Set();
        const calculatedShipping = itemsArr.reduce((sum, it) => {
          const pid = String(it?.productId || '');
          const qty = Number(it?.quantity ?? 0) || 0;
          const customShipping = getFreshCustomShipping(pid);

          if (customShipping > 0) {
            // Custom flat shipping - apply once per product type
            if (!processedProductIds.has(pid)) {
              processedProductIds.add(pid);
              return sum + customShipping;
            }
            return sum; // Already counted this product
          }

          // No custom shipping - use stored value (minimum 4.99)
          const storedCharge = Number(it?.shippingCharge ?? 0) || 0;
          return sum + (storedCharge * qty);
        }, 0);

        return {
          ...toOrderRow(doc),
          shipping: calculatedShipping > 0 ? calculatedShipping : Number(doc.shipping ?? 0),
          adminStatus: doc.adminStatus || normalizeStatus(doc.status),
        };
      }),
    });
  } catch (error) {
    console.error('Error loading orders:', error);
    res.status(500).json({ success: false, message: 'Failed to load orders' });
  }
});

// POST /api/orders/:id/cancel (user only)
router.post('/:id/cancel', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'user') {
      return res.status(403).json({ success: false, message: 'Access denied: User token required' });
    }

    const settings = await getOrCreateContentSettings();
    if (!settings.showOrderHistory) {
      return res.status(403).json({ success: false, message: 'Order history is disabled' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const _id = new mongoose.Types.ObjectId(id);
    const uid = new mongoose.Types.ObjectId(auth.userId);

    const nowIso = new Date().toISOString();
    const cancelClaim = await db.collection('orders').findOneAndUpdate(
      {
        _id,
        $or: [{ user: uid }, { 'customer.email': auth.email }],
        status: { $nin: ['cancelled', 'canceled', 'returned', 'delivered', 'shipped', 'completed'] },
      },
      {
        $set: { status: 'cancelled', [`statusTimestamps.cancelled`]: nowIso },
        $push: { statusHistory: { status: 'cancelled', at: nowIso, source: 'user' } },
      },
      { returnDocument: 'before' },
    );

    const order = cancelClaim?.value || (cancelClaim && cancelClaim._id ? cancelClaim : null);
    if (!order) {
      const existing = await db.collection('orders').findOne({
        _id,
        $or: [{ user: uid }, { 'customer.email': auth.email }],
      });
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      const existingStatus = normalizeStatus(existing.status);
      if (existingStatus === 'cancelled') {
        return res.json({
          success: true,
          alreadyCancelled: true,
          data: { id: String(existing._id), status: 'cancelled', refundRequest: null },
        });
      }
      return res.status(400).json({ success: false, message: `Order cannot be cancelled from status ${existingStatus}` });
    }

    // Best-effort: cancel Shiprocket order if shipment exists.
    try {
      const { Shipment } = require('../models/shipment');
      const shipment = await Shipment.findOne({ order: _id });
      const shiprocketOrderId = String(shipment?.shiprocketOrderId || '').trim();
      if (shipment && shiprocketOrderId) {
        const { cancelShiprocketOrders } = require('../services/shiprocket.service');
        const raw = await cancelShiprocketOrders({ ids: [shiprocketOrderId] });
        await Shipment.updateOne(
          { _id: shipment._id },
          {
            $set: {
              status: 'cancelled',
              cancelledAt: new Date(),
              lastError: '',
              nextRetryAfter: null,
              updatedAt: new Date(),
            },
            $push: { eventHistory: { status: 'cancelled', at: new Date(), raw } },
          },
        );
      }
    } catch (e) {
      console.error('Shiprocket cancel on user cancel failed:', e?.raw || e);
      try {
        const { Shipment } = require('../models/shipment');
        await Shipment.updateOne(
          { order: _id },
          {
            $set: { lastError: String(e?.message || 'Shiprocket cancel failed'), lastRetryAt: new Date(), updatedAt: new Date() },
            $push: { eventHistory: { status: 'failed', at: new Date(), raw: { error: e?.message, details: e?.raw } } },
          },
        );
      } catch (_e2) {
        // ignore
      }
    }

    let refundRequestDoc = null;
    try {
      const isPhonePePrepaid = String(order?.paymentMethod || '').toLowerCase() === 'phonepe';
      const rawOrderStatus = String(order?.status || '').trim().toLowerCase();
      if (isPhonePePrepaid && ['paid', 'processing', 'paid_but_shipment_failed'].includes(rawOrderStatus)) {
        const payment = await db.collection('payments').findOne({ order: _id, user: uid, provider: 'phonepe', status: 'completed' });
        if (payment) {
          const existing = await db.collection('refund_requests').findOne({ orderId: String(_id), paymentId: String(payment._id) });
          if (!existing) {
            const insert = await db.collection('refund_requests').insertOne({
              orderId: String(_id),
              paymentId: String(payment._id),
              userId: String(uid),
              amount: Number(payment.amount ?? order.total ?? 0) || 0,
              currency: String(payment.currency || order.currency || 'INR'),
              status: 'pending_admin_approval',
              createdAt: nowIso,
              updatedAt: nowIso,
              approvedAt: '',
              refundDueAt: '',
              processedAt: '',
              attemptCount: 0,
              lastError: '',
            });
            refundRequestDoc = {
              id: String(insert.insertedId),
              orderId: String(_id),
              paymentId: String(payment._id),
              status: 'pending_admin_approval',
              amount: Number(payment.amount ?? order.total ?? 0) || 0,
              createdAt: nowIso,
            };
          } else {
            refundRequestDoc = {
              id: String(existing._id),
              orderId: String(existing.orderId || _id),
              paymentId: String(existing.paymentId || ''),
              status: String(existing.status || 'pending_admin_approval'),
              amount: Number(existing.amount ?? payment.amount ?? order.total ?? 0) || 0,
              createdAt: String(existing.createdAt || nowIso),
            };
          }
        }
      }
    } catch (e) {
      console.error('Refund request creation on cancel error:', e);
    }

    const itemsArr = Array.isArray(order.items) ? order.items : [];
    const restockOps = itemsArr
      .map((it) => ({
        productId: String(it?.productId ?? ''),
        name: String(it?.name ?? ''),
        quantity: Math.max(0, Number(it?.quantity ?? 0) || 0),
      }))
      .filter((x) => x.productId && x.quantity > 0);

    await restoreStockForCancelledOrderOnce(db, _id);

    const io = req.app.get('io');
    if (io) {
      const orderPayload = {
        id: String(order._id),
        orderNumber: String(order.orderNumber || ''),
        status: 'cancelled',
        updatedAt: nowIso,
        source: 'user',
      };

      let notificationDoc = null;
      try {
        const title = 'Order Cancelled (By User)';
        const itemsSummary = restockOps
          .slice(0, 3)
          .map((it) => `${String(it.name || it.productId)} x${Number(it.quantity || 0)}`)
          .join(', ');
        const moreCount = Math.max(0, restockOps.length - 3);
        const message =
          `Order ${String(order.orderNumber || String(order._id))} cancelled by ${String(order?.customer?.name || '')}` +
          (itemsSummary ? ` (${itemsSummary}${moreCount ? ` +${moreCount} more` : ''})` : '');

        const insert = await db.collection('admin_notifications').insertOne({
          type: 'warning',
          title,
          message,
          read: false,
          createdAtIso: nowIso,
          data: {
            kind: 'order_cancelled',
            orderId: String(order._id),
            orderNumber: String(order.orderNumber || ''),
            userId: String(order.user || auth.userId || ''),
            userEmail: String(order?.customer?.email || auth.email || ''),
            customerName: String(order?.customer?.name || ''),
            items: restockOps,
            refundRequest: refundRequestDoc,
          },
        });
        notificationDoc = {
          id: String(insert.insertedId),
          type: 'warning',
          title,
          message,
          read: false,
          createdAtIso: nowIso,
          data: {
            kind: 'order_cancelled',
            orderId: String(order._id),
            orderNumber: String(order.orderNumber || ''),
            userId: String(order.user || auth.userId || ''),
            userEmail: String(order?.customer?.email || auth.email || ''),
            customerName: String(order?.customer?.name || ''),
            items: restockOps,
            refundRequest: refundRequestDoc,
          },
        };
      } catch (e) {
        console.error('Failed to persist admin notification:', e);
      }

      io.to('admin').emit('order:status_changed', orderPayload);
      io.to('admin').emit('order:cancelled', {
        ...orderPayload,
        userId: String(order.user || auth.userId || ''),
        userEmail: String(order?.customer?.email || auth.email || ''),
        customerName: String(order?.customer?.name || ''),
        items: restockOps,
      });

      if (notificationDoc) {
        io.to('admin').emit('admin:notification', notificationDoc);
      }

      io.to(`user:${auth.userId}`).emit('order:status_changed', orderPayload);
      io.to(`user_${auth.userId}`).emit('order:status_changed', orderPayload);
      if (auth.email) io.to(`user_email:${auth.email}`).emit('order:status_changed', orderPayload);

      try {
        const result = await getOrderStatusCounts(db, null);
        const payload = toStatsPayloadFromCounts(result.counts);
        payload.totalOrders = Number(result.totalOrders ?? 0) || 0;
        io.to('admin').emit('orders:counts', payload);
      } catch (_e) {
        // ignore
      }
    }

    try {
      const user = await UserModel.findById(auth.userId);
      const updatedOrder = {
        _id: order._id,
        orderNumber: String(order.orderNumber || ''),
        customer: order.customer || { name: '', email: '' },
      };
      domainEvents.emit('order:cancelled', { user, order: updatedOrder, by: 'user', io: req.app.get('io') });
    } catch (e) {
      console.error('User cancel order domain event error:', e);
    }

    return res.json({ success: true, message: 'Order cancelled', data: { id: String(order._id), status: 'cancelled' } });
  } catch (error) {
    console.error('User cancel order error:', error);
    return res.status(500).json({ success: false, message: 'Failed to cancel order' });
  }
});

// POST /api/orders/receipt (admin or owning user) - combined PDF, one order per page
router.post('/receipt', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    let PDFDocument;
    try {
      PDFDocument = require('pdfkit');
    } catch (e) {
      console.error('Missing pdfkit dependency:', e);
      return res.status(500).json({ success: false, message: 'Receipt service not available (missing pdfkit)' });
    }

    const idsRaw = Array.isArray(req.body?.ids)
      ? req.body.ids
      : Array.isArray(req.body?.orderIds)
        ? req.body.orderIds
        : Array.isArray(req.body?.selectedIds)
          ? req.body.selectedIds
          : [];

    const ids = Array.isArray(idsRaw)
      ? idsRaw
          .map((v) => {
            if (!v) return '';
            if (typeof v === 'string' || typeof v === 'number') return String(v);
            if (typeof v === 'object') return String(v.id || v._id || '');
            return '';
          })
          .map((s) => String(s || '').trim())
          .filter((s) => mongoose.Types.ObjectId.isValid(s))
      : [];

    if (!ids.length) {
      return res.status(400).json({ success: false, message: 'Provide ids' });
    }

    const objectIds = ids.map((id) => new mongoose.Types.ObjectId(id));
    const baseMatch = { _id: { $in: objectIds } };

    let docs = [];
    if (auth.type === 'admin') {
      docs = await db.collection('orders').find(baseMatch).sort({ createdAt: -1, _id: -1 }).toArray();
    } else {
      const uid = new mongoose.Types.ObjectId(auth.userId);
      docs = await db
        .collection('orders')
        .find({
          ...baseMatch,
          $or: [{ user: uid }, { 'customer.email': auth.email }],
        })
        .sort({ createdAt: -1, _id: -1 })
        .toArray();
    }

    if (!docs.length) {
      return res.status(404).json({ success: false, message: 'Orders not found' });
    }

    // Preload products for all items
    const allItems = docs.flatMap((d) => (Array.isArray(d.items) ? d.items : []));
    const allProductIds = allItems.map((i) => i && i.productId).filter(Boolean);
    const productMap = await getProductsByIds(db, allProductIds);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=orders-receipts.pdf');

    const pdf = new PDFDocument({ size: 'A4', margin: 48 });
    pdf.pipe(res);

    docs.forEach((order, idx) => {
      if (idx > 0) pdf.addPage();

      const itemsArr = Array.isArray(order.items) ? order.items : [];
      const enrichedItems = itemsArr.map((item) => {
        const pid = String(item?.productId ?? '');
        const product = productMap.get(pid);
        const selectedSize = String(item?.selectedSize ?? item?.size ?? '').trim();
        const selectedColor = String(item?.selectedColor ?? item?.color ?? '').trim();
        const selectedImageCandidate = String(item?.selectedImage ?? '').trim() || String(item?.image ?? '').trim();
        const fallbackProductImage = product ? String(product?.image || '') : '';
        const selectedImage =
          toAbsoluteUrl(req, selectedImageCandidate) ||
          toAbsoluteUrl(req, fallbackProductImage);

        return {
          name: String(item?.name || product?.name || ''),
          quantity: Number(item?.quantity ?? 0) || 0,
          price: Number(item?.price ?? 0) || 0,
          shippingCharge: Number(item?.shippingCharge ?? 0) || 0,
          isFlatShipping: Boolean(item?.isFlatShipping),
          selectedSize,
          selectedColor,
          selectedImage,
        };
      });

      pdf.fontSize(18).text('Order Receipt', { align: 'center' });
      pdf.moveDown(1);

      pdf.fontSize(12);
      pdf.text(`Receipt Date: ${new Date().toLocaleString()}`);
      pdf.text(`Order Number: ${String(order.orderNumber || '')}`);
      pdf.text(`Order Status: ${String(normalizeStatus(order.status) || '')}`);
      pdf.text(`Total: ${String(order.currency || 'INR')} ${Number(order.total || 0).toFixed(2)}`);
      pdf.moveDown(1);

      pdf.fontSize(13).text('Customer', { underline: true });
      pdf.fontSize(12);
      pdf.text(`Name: ${String(order.customer?.name || '')}`);
      pdf.text(`Email: ${String(order.customer?.email || '')}`);
      if (order.customer?.phone) pdf.text(`Phone: ${String(order.customer.phone)}`);
      pdf.moveDown(0.5);

      pdf.fontSize(13).text('Address', { underline: true });
      pdf.fontSize(12);
      pdf.text(String(order.address?.line1 || ''));
      if (order.address?.line2) pdf.text(String(order.address.line2));
      pdf.text(`${String(order.address?.city || '')}, ${String(order.address?.state || '')} ${String(order.address?.postalCode || '')}`);
      pdf.text(String(order.address?.country || ''));
      pdf.moveDown(1);

      pdf.fontSize(13).text('Items', { underline: true });
      pdf.moveDown(0.25);

      for (const it of enrichedItems) {
        pdf
          .fontSize(12)
          .text(`${String(it.name || '')}  |  Qty: ${Number(it.quantity || 0)}  |  Price: ${Number(it.price || 0).toFixed(2)}`);
        if (it.selectedSize || it.selectedColor) {
          pdf
            .fontSize(11)
            .fillColor('gray')
            .text(`Size: ${it.selectedSize || '-'}    Color: ${it.selectedColor || '-'}`);
          pdf.fillColor('black');
        }
        if (it.selectedImage) {
          pdf.fontSize(10).fillColor('gray').text(`Image: ${String(it.selectedImage)}`);
          pdf.fillColor('black');
        }
        // Show per-product shipping
        if (it.shippingCharge > 0) {
          if (it.isFlatShipping) {
            pdf.fontSize(10).fillColor('gray').text(`Shipping: ${Number(it.shippingCharge).toFixed(2)} (flat)`);
          } else {
            pdf.fontSize(10).fillColor('gray').text(`Shipping: ${Number(it.shippingCharge).toFixed(2)} per unit (Total: ${(it.shippingCharge * Number(it.quantity || 0)).toFixed(2)})`);
          }
          pdf.fillColor('black');
        } else if (it.shippingCharge === 0) {
          pdf.fontSize(10).fillColor('green').text('Free Shipping');
          pdf.fillColor('black');
        }
        pdf.moveDown(0.5);
      }

      pdf.moveDown(0.5);
      pdf.fontSize(12).text(`Subtotal: ${Number(order.subtotal || 0).toFixed(2)}`);
      pdf.fontSize(12).text(`Shipping: ${Number(order.shipping || 0).toFixed(2)}`);
      pdf.fontSize(12).text(`Tax: ${Number(order.tax || 0).toFixed(2)}`);
      pdf.fontSize(12).text(`Total: ${Number(order.total || 0).toFixed(2)}`, { underline: true });
    });

    pdf.end();
  } catch (error) {
    console.error('Combined order receipt error:', error);
    if (res.headersSent) {
      try {
        return res.end();
      } catch (_e2) {
        return;
      }
    }
    return res.status(500).json({ success: false, message: 'Failed to generate receipts' });
  }
});

// POST /api/orders/bulk/status (admin) - bulk accept/update
router.post('/bulk/status', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const idsRaw = Array.isArray(req.body?.ids)
      ? req.body.ids
      : Array.isArray(req.body?.orderIds)
        ? req.body.orderIds
        : Array.isArray(req.body?.selectedIds)
          ? req.body.selectedIds
          : [];
    const status = normalizeStatus(req.body?.status);
    const currentStatus = normalizeStatus(req.body?.currentStatus);
    const dateFrom = String(req.body?.dateFrom || '').trim();
    const dateTo = String(req.body?.dateTo || '').trim();

    if (!status) {
      return res.status(400).json({ success: false, message: 'Missing status' });
    }

    const filter = {};

    const ids = Array.isArray(idsRaw)
      ? idsRaw
          .map((v) => {
            if (!v) return '';
            if (typeof v === 'string' || typeof v === 'number') return String(v);
            if (typeof v === 'object') return String(v.id || v._id || '');
            return '';
          })
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      : [];

    if (ids.length) {
      const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
      if (!validIds.length) {
        return res.status(400).json({ success: false, message: 'No valid order ids provided' });
      }
      filter._id = { $in: validIds.map((id) => new mongoose.Types.ObjectId(id)) };
    }

    if (!ids.length) {
      // Allow bulk by date range when ids are not provided.
      // createdAtIso is stored as ISO string in this codebase; lexicographic compare works for ISO.
      if (dateFrom || dateTo) {
        filter.createdAtIso = {};
        if (dateFrom) filter.createdAtIso.$gte = dateFrom;
        if (dateTo) filter.createdAtIso.$lte = dateTo;
      }
      if (!dateFrom && !dateTo) {
        return res.status(400).json({
          success: false,
          message: 'Provide ids or dateFrom/dateTo',
        });
      }
    }

    if (currentStatus) {
      filter.status = currentStatus;
    }

    const result = await db.collection('orders').updateMany(filter, { $set: { status } });

    // Return ids affected (best-effort)
    const affected = await db
      .collection('orders')
      .find(filter)
      .project({ _id: 1 })
      .limit(5000)
      .toArray();

    return res.json({
      success: true,
      data: {
        matched: Number(result.matchedCount ?? 0) || 0,
        modified: Number(result.modifiedCount ?? 0) || 0,
        ids: affected.map((d) => String(d._id)),
      },
    });
  } catch (error) {
    console.error('Error bulk updating order status:', error);
    return res.status(500).json({ success: false, message: 'Failed to bulk update order status' });
  }
});

// PUT /api/orders/:id/status (used by admin UI)
router.put('/:id/status', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const status = normalizeStatus(req.body?.status);
    if (!status) {
      return res.status(400).json({ success: false, message: 'Missing status' });
    }

    const nowIso = new Date().toISOString();
    const _id = new mongoose.Types.ObjectId(id);

    const existing = await db.collection('orders').findOne({ _id });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const currentStatus = normalizeStatus(existing.status);
    
    // Allow cancelled to delivered transition
    if (currentStatus === 'cancelled' && status === 'delivered') {
      // Skip validation for this specific transition
    } else {
      try {
        validateTransition('order', currentStatus, status);
      } catch (e) {
        return res.status(400).json({ success: false, message: e.message });
      }
    }

    const result = await db.collection('orders').findOneAndUpdate(
      { _id },
      {
        $set: {
          status,
          updatedAt: new Date(nowIso),
          updatedAtIso: nowIso,
          [`statusTimestamps.${status}`]: nowIso,
        },
        $push: { statusHistory: { status, at: nowIso, source: 'admin', by: String(auth.admin?._id || '') } },
      },
      { returnDocument: 'after' },
    );

    if (!result?.value) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const updated = result.value;
    const io = req.app.get('io');

    if (status === 'cancelled') {
      await restoreStockForCancelledOrderOnce(db, _id);
      try {
        const { Shipment } = require('../models/shipment');
        const shipment = await Shipment.findOne({ order: _id });
        const shiprocketOrderId = String(shipment?.shiprocketOrderId || '').trim();
        if (shipment && shiprocketOrderId && shipment.status !== 'cancelled') {
          const { cancelShiprocketOrders } = require('../services/shiprocket.service');
          const raw = await cancelShiprocketOrders({ ids: [shiprocketOrderId] });
          await Shipment.updateOne(
            { _id: shipment._id },
            {
              $set: {
                status: 'cancelled',
                cancelledAt: new Date(),
                lastError: '',
                nextRetryAfter: null,
                updatedAt: new Date(),
              },
              $push: { eventHistory: { status: 'cancelled', at: new Date(), raw } },
            },
          );
        }
      } catch (e) {
        console.error('Shiprocket cancel on admin cancel failed:', e?.raw || e);
        try {
          const { Shipment } = require('../models/shipment');
          await Shipment.updateOne(
            { order: _id },
            {
              $set: { lastError: String(e?.message || 'Shiprocket cancel failed'), lastRetryAt: new Date(), updatedAt: new Date() },
              $push: { eventHistory: { status: 'failed', at: new Date(), raw: { error: e?.message, details: e?.raw } } },
            },
          );
        } catch (_e2) {
          // ignore
        }
      }
    }

    const orderPayload = {
      id: String(updated._id),
      orderNumber: String(updated.orderNumber || ''),
      status: normalizeStatus(updated.status),
      updatedAt: nowIso,
      source: 'admin',
    };

    if (io) {
      io.to('admin').emit('order:status_changed', orderPayload);

      const userId = updated.user ? String(updated.user) : '';
      const userEmail = String(updated?.customer?.email || '').toLowerCase();
      if (userId) {
        io.to(`user:${userId}`).emit('order:status_changed', orderPayload);
        io.to(`user_${userId}`).emit('order:status_changed', orderPayload);
      }
      if (userEmail) {
        io.to(`user_email:${userEmail}`).emit('order:status_changed', orderPayload);
      }
    }

    try {
      const userDoc = updated.user ? await UserModel.findById(String(updated.user)) : null;
      const orderDoc = {
        _id: updated._id,
        orderNumber: String(updated.orderNumber || ''),
        customer: updated.customer || { name: '', email: '' },
        total: Number(updated.total ?? 0) || 0,
        items: Array.isArray(updated.items) ? updated.items : [],
      };

      if (status === 'processing') {
        domainEvents.emit('order:confirmed', { user: userDoc, order: orderDoc, io });
      }
      if (status === 'shipped') {
        domainEvents.emit('order:shipped', { user: userDoc, order: orderDoc, shipment: updated.shipment || {}, io });
      }
      if (status === 'delivered') {
        domainEvents.emit('order:delivered', { user: userDoc, order: orderDoc, io });
      }
      if (status === 'cancelled') {
        domainEvents.emit('order:cancelled', { user: userDoc, order: orderDoc, by: 'admin', io });
      }
    } catch (e) {
      console.error('Admin order status domain event error:', e);
    }

    res.json({
      success: true,
      data: { id: String(result.value._id), status: result.value.status },
    });
  } catch (error) {
    console.error('Error updating order status:', error);
    res.status(500).json({ success: false, message: 'Failed to update order status' });
  }
});

// GET /api/orders/stats - counts by status
// - Admin token: global counts
// - User token: counts scoped to that user's orders
router.get('/stats', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    if (auth.type === 'user') {
      const settings = await getOrCreateContentSettings();
      if (!settings.showOrderHistory) {
        return res.status(403).json({ success: false, message: 'Order history is disabled' });
      }
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    let matchStage = null;
    if (auth.type === 'user') {
      const uid = new mongoose.Types.ObjectId(auth.userId);
      const email = auth.email;
      matchStage = { $or: [{ user: uid }, { 'customer.email': email }] };
    }

    const result = await getOrderStatusCounts(db, matchStage);
    const payload = toStatsPayloadFromCounts(result.counts);
    payload.totalOrders = Number(result.totalOrders ?? 0) || 0;

    res.json({ success: true, data: payload });
  } catch (error) {
    console.error('Error loading order stats:', error);
    res.status(500).json({ success: false, message: 'Failed to load order stats' });
  }
});

// GET /api/orders/my/stats (user only) - backward compatible alias
router.get('/my/stats', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'user') {
      return res.status(403).json({ success: false, message: 'Access denied: User token required' });
    }

    const settings = await getOrCreateContentSettings();
    if (!settings.showOrderHistory) {
      return res.status(403).json({ success: false, message: 'Order history is disabled' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const uid = new mongoose.Types.ObjectId(auth.userId);
    const email = auth.email;

    const result = await getOrderStatusCounts(db, {
      $and: [{ $or: [{ user: uid }, { 'customer.email': email }] }, visibleOrdersMatch()],
    });
    const payload = toStatsPayloadFromCounts(result.counts);
    payload.totalOrders = Number(result.totalOrders ?? 0) || 0;

    res.json({ success: true, data: payload });
  } catch (error) {
    console.error('Error loading my order stats:', error);
    res.status(500).json({ success: false, message: 'Failed to load order stats' });
  }
});

// GET /api/orders/my (user only) - list current user's orders
router.get('/my', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'user') {
      return res.status(403).json({ success: false, message: 'Access denied: User token required' });
    }

    const settings = await getOrCreateContentSettings();
    if (!settings.showOrderHistory) {
      return res.status(403).json({ success: false, message: 'Order history is disabled' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const uid = new mongoose.Types.ObjectId(auth.userId);
    const email = auth.email;

    const pipeline = [
      {
        $match: {
          $and: [
            { $or: [{ user: uid }, { 'customer.email': email }] },
            visibleOrdersMatch(),
          ],
        },
      },
      {
        $lookup: {
          from: 'payments',
          let: { oid: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$order', '$$oid'] } } },
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: 1 },
          ],
          as: 'payment',
        },
      },
      { $unwind: { path: '$payment', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'shipments',
          localField: '_id',
          foreignField: 'order',
          as: 'shipment',
        },
      },
      { $unwind: { path: '$shipment', preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: 200 },
    ];

    const docs = await db.collection('orders').aggregate(pipeline).toArray();
    const myProductIds = docs.flatMap((d) => (Array.isArray(d.items) ? d.items.map((i) => i?.productId).filter(Boolean) : []));
    const myProductMap = await getProductsByIds(db, myProductIds);

    res.json({
      success: true,
      data: docs.map((doc) => ({
        ...toOrderRow(doc),
        ...computeOrderFinancials(doc, doc.payment),
        total: Number(doc.total ?? 0) || 0,
        subtotal: Number(doc.subtotal ?? 0) || 0,
        tax: Number(doc.tax ?? 0) || 0,
        createdAtIso: doc.createdAtIso || (doc.createdAt ? new Date(doc.createdAt).toISOString() : ''),
        customerPhone: String(doc?.customer?.phone || ''),
        address: doc?.address && typeof doc.address === 'object'
          ? {
              line1: String(doc.address.line1 || ''),
              line2: String(doc.address.line2 || ''),
              city: String(doc.address.city || ''),
              state: String(doc.address.state || ''),
              postalCode: String(doc.address.postalCode || ''),
              country: String(doc.address.country || 'India'),
            }
          : null,
        itemsDetail: Array.isArray(doc.items)
          ? doc.items.map((it) => normalizeOrderItemSnapshot(req, it, myProductMap.get(String(it?.productId ?? '')) || null))
          : [],
        orderStatus: normalizeStatus(doc.status),
        adminStatus: doc.adminStatus || normalizeStatus(doc.status), // Add admin status for display
        payment: doc.payment ? {
          provider: String(doc.payment.provider || ''),
          paymentMethod: String(doc.payment.paymentMethod || doc.payment.provider || ''),
          paymentMode: String(doc.payment.paymentMode || ''),
          transactionId: String(doc.payment.transactionId || ''),
          payerVpa: String(doc.payment.metadata?.payerVpa || ''),
          status: String(doc.payment.status || ''),
        } : null,
      })),
    });
  } catch (error) {
    console.error('Error loading my orders:', error);
    res.status(500).json({ success: false, message: 'Failed to load orders' });
  }
});

// GET /api/orders (admin only) - list all orders
router.get('/', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const pipeline = [
      {
        $match: visibleOrdersMatch(),
      },
      {
        $lookup: {
          from: 'payments',
          let: { oid: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$order', '$$oid'] } } },
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: 1 },
          ],
          as: 'payment',
        },
      },
      { $unwind: { path: '$payment', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'shipments',
          localField: '_id',
          foreignField: 'order',
          as: 'shipment',
        },
      },
      { $unwind: { path: '$shipment', preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: 200 },
    ];

    const docs = await db.collection('orders').aggregate(pipeline).toArray();
    const adminProductIds = docs.flatMap((d) => (Array.isArray(d.items) ? d.items.map((i) => i?.productId).filter(Boolean) : []));
    const adminProductMap = await getProductsByIds(db, adminProductIds);

    res.json({
      success: true,
      data: docs.map((doc) => ({
        ...toOrderRow(doc),
        ...computeOrderFinancials(doc, doc.payment),
        total: Number(doc.total ?? 0) || 0,
        createdAtIso: doc.createdAtIso || (doc.createdAt ? new Date(doc.createdAt).toISOString() : ''),
        itemsDetail: Array.isArray(doc.items)
          ? doc.items.map((it) => normalizeOrderItemSnapshot(req, it, adminProductMap.get(String(it?.productId ?? '')) || null))
          : [],
        orderStatus: normalizeStatus(doc.status),
        adminStatus: doc.adminStatus || normalizeStatus(doc.status), // Add admin status for display
        payment: doc.payment ? {
          provider: String(doc.payment.provider || ''),
          paymentMethod: String(doc.payment.paymentMethod || doc.payment.provider || ''),
          paymentMode: String(doc.payment.paymentMode || ''),
          transactionId: String(doc.payment.transactionId || ''),
          payerVpa: String(doc.payment.metadata?.payerVpa || ''),
          status: String(doc.payment.status || ''),
        } : null,
      })),
    });
  } catch (error) {
    console.error('Error loading orders:', error);
    res.status(500).json({ success: false, message: 'Failed to load orders' });
  }
});

// GET /api/orders/:id (used by admin UI)
router.get('/:id', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const _id = new mongoose.Types.ObjectId(id);
    let doc;

    if (auth.type === 'admin') {
      doc = await db.collection('orders').findOne({ _id });
    } else {
      const uid = new mongoose.Types.ObjectId(auth.userId);
      doc = await db.collection('orders').findOne({
        _id,
        $or: [{ user: uid }, { 'customer.email': auth.email }],
      });
    }

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    let payment = null;
    try {
      const payments = await db.collection('payments')
        .find({ order: _id })
        .sort({ createdAt: -1, _id: -1 })
        .limit(1)
        .toArray();
      if (payments && payments[0]) {
        payment = {
          provider: String(payments[0].provider || ''),
          paymentMethod: String(payments[0].paymentMethod || payments[0].provider || ''),
          paymentMode: String(payments[0].paymentMode || ''),
          transactionId: String(payments[0].transactionId || ''),
          payerVpa: String(payments[0]?.metadata?.payerVpa || ''),
          status: String(payments[0].status || ''),
        };
      }
    } catch (_e) {
      payment = null;
    }

    const itemsArr = Array.isArray(doc.items) ? doc.items : [];
    const productIds = itemsArr.map((i) => i && i.productId).filter(Boolean);
    const productMap = await getProductsByIds(db, productIds);

    const enrichedItems = itemsArr.map((item) => {
      const pid = String(item?.productId ?? '');
      const product = productMap.get(pid);

      const selectedSize = String(item?.selectedSize ?? item?.size ?? '').trim();
      const selectedColor = String(item?.selectedColor ?? item?.color ?? '').trim();
      const selectedImageCandidate = String(item?.selectedImage ?? '').trim() || String(item?.image ?? '').trim();
      const selectedImage = resolveItemImage(req, {
        itemImage: selectedImageCandidate,
        product,
        selectedColor,
      });

      return {
        productId: pid,
        name: String(item?.name || product?.name || ''),
        price: Number(item?.price ?? 0) || 0,
        quantity: Number(item?.quantity ?? 0) || 0,
        selectedSize,
        selectedColor,
        selectedImage,
        shippingCharge: Number(item?.shippingCharge ?? 0) || 0,
        isFlatShipping: Boolean(item?.isFlatShipping),
        product: product
          ? {
              id: String(product._id),
              slug: String(product.slug || ''),
              name: String(product.name || ''),
              image: resolveAssetUrl(req, extractProductPrimaryImage(product)),
              galleryImages: extractProductGalleryUrls(product)
                .map((u) => resolveAssetUrl(req, u))
                .filter(Boolean),
            }
          : null,
      };
    });

    // Fetch shipment details
    const shipment = await db.collection('shipments').findOne({ order: _id });

    let refundRequest = null;
    try {
      if (auth.type === 'admin') {
        const rr = await db.collection('refund_requests').find({ orderId: String(_id) }).sort({ createdAt: -1, _id: -1 }).limit(1).toArray();
        if (rr && rr[0]) {
          refundRequest = {
            id: String(rr[0]._id),
            status: String(rr[0].status || ''),
            amount: Number(rr[0].amount ?? 0) || 0,
            currency: String(rr[0].currency || 'INR'),
            createdAt: String(rr[0].createdAt || ''),
            approvedAt: String(rr[0].approvedAt || ''),
            refundDueAt: String(rr[0].refundDueAt || ''),
            processedAt: String(rr[0].processedAt || ''),
          };
        }
      }
    } catch (e) {
      console.error('Refund request lookup error:', e);
    }

    res.json({
      success: true,
      data: {
        ...doc,
        ...computeOrderFinancials(doc, payment),
        id: String(doc._id),
        status: normalizeStatus(doc.status),
        adminStatus: doc.adminStatus || normalizeStatus(doc.status), // Add admin status for display
        items: enrichedItems,
        trackingNumber: String(shipment?.awbNumber || ''),
        courierName: String(shipment?.courierName || ''),
        trackingUrl: String(shipment?.trackingUrl || ''),
        shipment: shipment ? {
          id: String(shipment._id),
          shiprocketOrderId: shipment.shiprocketOrderId,
          awbNumber: shipment.awbNumber,
          courierName: shipment.courierName,
          status: shipment.status,
          trackingUrl: shipment.trackingUrl,
          estimatedDelivery: shipment.estimatedDelivery,
          eventHistory: shipment.eventHistory || [],
        } : null,
        payment,
        refundRequest,
        statusHistory: Array.isArray(doc?.statusHistory) ? doc.statusHistory : [],
        statusTimestamps: doc?.statusTimestamps && typeof doc.statusTimestamps === 'object' ? doc.statusTimestamps : {},
      },
    });
  } catch (error) {
    console.error('Error fetching order:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order' });
  }
});

// GET /api/orders/:id/receipt (admin only)
router.get('/:id/receipt', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    let PDFDocument;
    try {
      PDFDocument = require('pdfkit');
    } catch (e) {
      console.error('Missing pdfkit dependency:', e);
      return res.status(500).json({ success: false, message: 'Receipt service not available (missing pdfkit)' });
    }

    const _id = new mongoose.Types.ObjectId(id);
    let order;
    if (auth.type === 'admin') {
      order = await db.collection('orders').findOne({ _id });
    } else {
      const uid = new mongoose.Types.ObjectId(auth.userId);
      order = await db.collection('orders').findOne({
        _id,
        $or: [{ user: uid }, { 'customer.email': auth.email }],
      });
    }
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const itemsArr = Array.isArray(order.items) ? order.items : [];
    const productIds = itemsArr.map((i) => i && i.productId).filter(Boolean);
    const productMap = await getProductsByIds(db, productIds);

    const enrichedItems = itemsArr.map((item) => {
      const pid = String(item?.productId ?? '');
      const product = productMap.get(pid);

      const selectedSize = String(item?.selectedSize ?? item?.size ?? '').trim();
      const selectedColor = String(item?.selectedColor ?? item?.color ?? '').trim();
      const selectedImageCandidate = String(item?.selectedImage ?? '').trim() || String(item?.image ?? '').trim();
      const fallbackProductImage = product ? String(product?.image || '') : '';
      const selectedImage =
        toAbsoluteUrl(req, selectedImageCandidate) ||
        toAbsoluteUrl(req, fallbackProductImage);

      return {
        name: String(item?.name || product?.name || ''),
        quantity: Number(item?.quantity ?? 0) || 0,
        price: Number(item?.price ?? 0) || 0,
        selectedSize,
        selectedColor,
        selectedImage,
      };
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=order-receipt-${String(order.orderNumber || id)}.pdf`,
    );

    const pdf = new PDFDocument({ size: 'A4', margin: 48 });
    pdf.pipe(res);

    pdf.fontSize(18).text('Order Receipt', { align: 'center' });
    pdf.moveDown(1);

    pdf.fontSize(12);
    pdf.text(`Receipt Date: ${new Date().toLocaleString()}`);
    pdf.text(`Order Number: ${String(order.orderNumber || '')}`);
    pdf.text(`Order Status: ${String(normalizeStatus(order.status) || '')}`);
    pdf.text(`Total: ${String(order.currency || 'INR')} ${Number(order.total || 0).toFixed(2)}`);
    pdf.moveDown(1);

    pdf.fontSize(13).text('Customer', { underline: true });
    pdf.fontSize(12);
    pdf.text(`Name: ${String(order.customer?.name || '')}`);
    pdf.text(`Email: ${String(order.customer?.email || '')}`);
    if (order.customer?.phone) pdf.text(`Phone: ${String(order.customer.phone)}`);
    pdf.moveDown(0.5);

    pdf.fontSize(13).text('Address', { underline: true });
    pdf.fontSize(12);
    pdf.text(String(order.address?.line1 || ''));
    if (order.address?.line2) pdf.text(String(order.address.line2));
    pdf.text(`${String(order.address?.city || '')}, ${String(order.address?.state || '')} ${String(order.address?.postalCode || '')}`);
    pdf.text(String(order.address?.country || ''));
    pdf.moveDown(1);

    pdf.fontSize(13).text('Items', { underline: true });
    pdf.moveDown(0.25);

    for (const it of enrichedItems) {
      pdf
        .fontSize(12)
        .text(`${String(it.name || '')}  |  Qty: ${Number(it.quantity || 0)}  |  Price: ${Number(it.price || 0).toFixed(2)}`);
      if (it.selectedSize || it.selectedColor) {
        pdf
          .fontSize(11)
          .fillColor('gray')
          .text(`Size: ${it.selectedSize || '-'}    Color: ${it.selectedColor || '-'}`);
        pdf.fillColor('black');
      }
      if (it.selectedImage) {
        pdf.fontSize(10).fillColor('gray').text(`Image: ${String(it.selectedImage)}`);
        pdf.fillColor('black');
      }
      pdf.moveDown(0.5);
    }

    pdf.moveDown(0.5);
    pdf.fontSize(12).text(`Subtotal: ${Number(order.subtotal || 0).toFixed(2)}`);
    pdf.fontSize(12).text(`Shipping: ${Number(order.shipping || 0).toFixed(2)}`);
    pdf.fontSize(12).text(`Tax: ${Number(order.tax || 0).toFixed(2)}`);
    pdf.fontSize(12).text(`Total: ${Number(order.total || 0).toFixed(2)}`, { underline: true });

    pdf.end();
  } catch (error) {
    console.error('Order receipt error:', error);
    if (res.headersSent) {
      try {
        return res.end();
      } catch (_e2) {
        return;
      }
    }
    return res.status(500).json({ success: false, message: 'Failed to generate order receipt' });
  }
});

// GET /api/orders/:id/tracking (admin or owning user)
router.get('/:id/tracking', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const _id = new mongoose.Types.ObjectId(id);

    let doc;
    if (auth.type === 'admin') {
      doc = await db.collection('orders').findOne({ _id });
    } else {
      const uid = new mongoose.Types.ObjectId(auth.userId);
      doc = await db.collection('orders').findOne({
        _id,
        $or: [{ user: uid }, { 'customer.email': auth.email }],
      });
    }

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    let shipment = null;
    try {
      const { Shipment } = require('../models/shipment');
      shipment = await Shipment.findOne({ order: _id }).lean();
    } catch (_e) {
      shipment = null;
    }

    const toIsoMaybe = (v) => {
      if (!v) return '';
      if (v instanceof Date) return v.toISOString();
      const s = String(v);
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
      return s;
    };

    const timeline = [];
    const history = Array.isArray(shipment?.eventHistory) ? shipment.eventHistory : [];
    for (const h of history) {
      const raw = h?.raw;
      timeline.push({
        at: toIsoMaybe(h?.at),
        status: String(h?.status || ''),
        location: '',
        activity: '',
        source: 'shiprocket',
        raw,
      });

      const scans = Array.isArray(raw?.scans) ? raw.scans : [];
      for (const s of scans) {
        timeline.push({
          at: toIsoMaybe(s?.date),
          status: String(s?.status || ''),
          location: String(s?.location || ''),
          activity: String(s?.activity || ''),
          source: 'shiprocket_scan',
          raw: s,
        });
      }
    }

    timeline.sort((a, b) => {
      const da = new Date(a.at);
      const dbb = new Date(b.at);
      const ta = Number.isNaN(da.getTime()) ? 0 : da.getTime();
      const tb = Number.isNaN(dbb.getTime()) ? 0 : dbb.getTime();
      return tb - ta;
    });

    return res.json({
      success: true,
      data: {
        orderId: String(doc._id),
        orderNumber: String(doc.orderNumber || ''),
        status: normalizeStatus(doc.status),
        trackingNumber: String(shipment?.awbNumber || doc?.tracking?.trackingNumber || ''),
        courierName: String(shipment?.courierName || doc?.tracking?.courierName || ''),
        trackingUrl: String(shipment?.trackingUrl || doc?.tracking?.trackingUrl || ''),
        shipment: shipment
          ? {
              id: String(shipment._id),
              status: String(shipment.status || ''),
              shiprocketOrderId: String(shipment.shiprocketOrderId || ''),
              shiprocketShipmentId: String(shipment.shiprocketShipmentId || ''),
              courierId: Number(shipment.courierId || 0) || 0,
              awbNumber: String(shipment.awbNumber || ''),
              courierName: String(shipment.courierName || ''),
              trackingUrl: String(shipment.trackingUrl || ''),
              lastError: String(shipment.lastError || ''),
              retryCount: Number(shipment.retryCount || 0) || 0,
              nextRetryAfter: shipment.nextRetryAfter ? new Date(shipment.nextRetryAfter).toISOString() : null,
              estimatedDelivery: shipment.estimatedDelivery ? new Date(shipment.estimatedDelivery).toISOString() : null,
              updatedAt: shipment.updatedAt ? new Date(shipment.updatedAt).toISOString() : null,
            }
          : null,
        timeline,
        statusHistory: Array.isArray(doc?.statusHistory) ? doc.statusHistory : [],
        statusTimestamps: doc?.statusTimestamps && typeof doc.statusTimestamps === 'object' ? doc.statusTimestamps : {},
      },
    });
  } catch (error) {
    console.error('Error fetching order tracking:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch tracking' });
  }
});

// PUT /api/orders/:id/tracking (admin only)
router.put('/:id/tracking', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied: Admin token required' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const trackingNumber = String(req.body?.trackingNumber || '').trim();
    const courierName = String(req.body?.courierName || '').trim();
    const trackingUrl = String(req.body?.trackingUrl || '').trim();

    const _id = new mongoose.Types.ObjectId(id);
    const result = await db.collection('orders').findOneAndUpdate(
      { _id },
      {
        $set: {
          'tracking.trackingNumber': trackingNumber,
          'tracking.courierName': courierName,
          'tracking.trackingUrl': trackingUrl,
        },
      },
      { returnDocument: 'after' },
    );

    if (!result?.value) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const io = req.app.get('io');
    if (io) {
      io.to('admin').emit('order:tracking_updated', {
        id: String(result.value._id),
        orderNumber: String(result.value.orderNumber || ''),
        trackingNumber: String(result.value?.tracking?.trackingNumber || ''),
        courierName: String(result.value?.tracking?.courierName || ''),
        trackingUrl: String(result.value?.tracking?.trackingUrl || ''),
      });

      const userId = result.value?.user ? String(result.value.user) : '';
      const email = String(result.value?.customer?.email || '').toLowerCase();
      if (userId) io.to(`user:${userId}`).emit('order:tracking_updated', {
        id: String(result.value._id),
        orderNumber: String(result.value.orderNumber || ''),
        trackingNumber: String(result.value?.tracking?.trackingNumber || ''),
        courierName: String(result.value?.tracking?.courierName || ''),
        trackingUrl: String(result.value?.tracking?.trackingUrl || ''),
      });
      if (email) io.to(`user_email:${email}`).emit('order:tracking_updated', {
        id: String(result.value._id),
        orderNumber: String(result.value.orderNumber || ''),
        trackingNumber: String(result.value?.tracking?.trackingNumber || ''),
        courierName: String(result.value?.tracking?.courierName || ''),
        trackingUrl: String(result.value?.tracking?.trackingUrl || ''),
      });
    }

    return res.json({
      success: true,
      data: {
        orderId: String(result.value._id),
        trackingNumber: String(result.value?.tracking?.trackingNumber || ''),
        courierName: String(result.value?.tracking?.courierName || ''),
        trackingUrl: String(result.value?.tracking?.trackingUrl || ''),
      },
    });
  } catch (error) {
    console.error('Error updating tracking:', error);
    return res.status(500).json({ success: false, message: 'Failed to update tracking' });
  }
});

// GET /api/orders/:id/shipment-timeline (admin or owning user)
// GET /api/orders/by-number/:orderNumber/shipment-timeline (admin or owning user)
router.get('/by-number/:orderNumber/shipment-timeline', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const orderNumber = String(req.params.orderNumber || '').trim();
    if (!orderNumber) {
      return res.status(400).json({ success: false, message: 'Invalid orderNumber' });
    }

    let doc;
    if (auth.type === 'admin') {
      doc = await db.collection('orders').findOne({ orderNumber });
    } else {
      doc = await db.collection('orders').findOne({
        orderNumber,
        $or: [{ user: new mongoose.Types.ObjectId(auth.userId) }, { 'customer.email': auth.email }],
      });
    }

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const { Shipment } = require('../models/shipment');
    const shipment = await Shipment.findOne({ order: doc._id }).lean();

    const toIsoMaybe = (v) => {
      if (!v) return '';
      if (v instanceof Date) return v.toISOString();
      const s = String(v);
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
      return s;
    };

    const timeline = [];
    const history = Array.isArray(shipment?.eventHistory) ? shipment.eventHistory : [];
    for (const h of history) {
      const raw = h?.raw;
      timeline.push({
        at: toIsoMaybe(h?.at),
        status: String(h?.status || ''),
        location: '',
        activity: '',
        source: 'shiprocket',
        raw,
      });

      const scans = Array.isArray(raw?.scans) ? raw.scans : [];
      for (const s of scans) {
        timeline.push({
          at: toIsoMaybe(s?.date),
          status: String(s?.status || ''),
          location: String(s?.location || ''),
          activity: String(s?.activity || ''),
          source: 'shiprocket_scan',
          raw: s,
        });
      }
    }

    timeline.sort((a, b) => {
      const da = new Date(a.at);
      const dbb = new Date(b.at);
      const ta = Number.isNaN(da.getTime()) ? 0 : da.getTime();
      const tb = Number.isNaN(dbb.getTime()) ? 0 : dbb.getTime();
      return tb - ta;
    });

    return res.json({
      success: true,
      data: {
        orderId: String(doc._id),
        orderNumber: String(doc.orderNumber || ''),
        shipment: shipment
          ? {
              id: String(shipment._id),
              awbNumber: String(shipment.awbNumber || ''),
              courierName: String(shipment.courierName || ''),
              trackingUrl: String(shipment.trackingUrl || ''),
              status: String(shipment.status || ''),
              shiprocketOrderId: String(shipment.shiprocketOrderId || ''),
              shiprocketShipmentId: String(shipment.shiprocketShipmentId || ''),
              courierId: Number(shipment.courierId || 0) || 0,
              lastError: String(shipment.lastError || ''),
              retryCount: Number(shipment.retryCount || 0) || 0,
              nextRetryAfter: shipment.nextRetryAfter ? new Date(shipment.nextRetryAfter).toISOString() : null,
              estimatedDelivery: shipment.estimatedDelivery ? new Date(shipment.estimatedDelivery).toISOString() : null,
              updatedAt: shipment.updatedAt ? new Date(shipment.updatedAt).toISOString() : null,
            }
          : null,
        timeline,
      },
    });
  } catch (error) {
    console.error('Error fetching shipment timeline by orderNumber:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch shipment timeline' });
  }
});

// GET /api/orders/:id/shipment-timeline (admin or owning user)
router.get('/:id/shipment-timeline', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const id = String(req.params.id);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const _id = new mongoose.Types.ObjectId(id);

    let doc;
    if (auth.type === 'admin') {
      doc = await db.collection('orders').findOne({ _id });
    } else {
      const uid = new mongoose.Types.ObjectId(auth.userId);
      doc = await db.collection('orders').findOne({
        _id,
        $or: [{ user: uid }, { 'customer.email': auth.email }],
      });
    }

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const { Shipment } = require('../models/shipment');
    const shipment = await Shipment.findOne({ order: _id }).lean();

    const toIsoMaybe = (v) => {
      if (!v) return '';
      if (v instanceof Date) return v.toISOString();
      const s = String(v);
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
      return s;
    };

    const timeline = [];
    const history = Array.isArray(shipment?.eventHistory) ? shipment.eventHistory : [];
    for (const h of history) {
      const raw = h?.raw;
      timeline.push({
        at: toIsoMaybe(h?.at),
        status: String(h?.status || ''),
        location: '',
        activity: '',
        source: 'shiprocket',
        raw,
      });

      const scans = Array.isArray(raw?.scans) ? raw.scans : [];
      for (const s of scans) {
        timeline.push({
          at: toIsoMaybe(s?.date),
          status: String(s?.status || ''),
          location: String(s?.location || ''),
          activity: String(s?.activity || ''),
          source: 'shiprocket_scan',
          raw: s,
        });
      }
    }

    // Sort newest first (if parsing fails, keep stable ordering)
    timeline.sort((a, b) => {
      const da = new Date(a.at);
      const dbb = new Date(b.at);
      const ta = Number.isNaN(da.getTime()) ? 0 : da.getTime();
      const tb = Number.isNaN(dbb.getTime()) ? 0 : dbb.getTime();
      return tb - ta;
    });

    return res.json({
      success: true,
      data: {
        orderId: String(doc._id),
        orderNumber: String(doc.orderNumber || ''),
        shipment: shipment ? {
          id: String(shipment._id),
          awbNumber: String(shipment.awbNumber || ''),
          courierName: String(shipment.courierName || ''),
          trackingUrl: String(shipment.trackingUrl || ''),
          status: String(shipment.status || ''),
          shiprocketOrderId: String(shipment.shiprocketOrderId || ''),
          shiprocketShipmentId: String(shipment.shiprocketShipmentId || ''),
          courierId: Number(shipment.courierId || 0) || 0,
          lastError: String(shipment.lastError || ''),
          retryCount: Number(shipment.retryCount || 0) || 0,
          nextRetryAfter: shipment.nextRetryAfter ? new Date(shipment.nextRetryAfter).toISOString() : null,
          estimatedDelivery: shipment.estimatedDelivery ? new Date(shipment.estimatedDelivery).toISOString() : null,
          updatedAt: shipment.updatedAt ? new Date(shipment.updatedAt).toISOString() : null,
        } : null,
        timeline,
      },
    });
  } catch (error) {
    console.error('Error fetching shipment timeline:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch shipment timeline' });
  }
});

router.adjustStockForOrderOnce = adjustStockForOrderOnce;
module.exports = router;
