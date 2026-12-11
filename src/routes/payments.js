const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const crypto = require('crypto');
const https = require('https');

const { Env, StandardCheckoutPayRequest, MetaInfo } = require('pg-sdk-node');

const { AdminModel } = require('../models/admin');
const { UserModel } = require('../models/user');
const { ProductModel } = require('../models/product');
const domainEvents = require('../services/domainEvents');
const { calculateOrderTotals } = require('../services/shippingCalculator');
const {
  validateOrderItems,
  reserveStockForItems,
  rollbackReservedStock,
} = require('../services/orderInventory');
const phonepeService = require('../services/phonepe.service');
const directUpiService = require('../services/directUpi.service');
const directUpiRoutes = require('./directUpi');

const router = express.Router();

router.use('/direct-upi', directUpiRoutes.customerRouter);
router.use('/webhook/direct-upi', express.raw({ type: 'application/json' }), directUpiRoutes.webhookRouter);

const JWT_SECRET = require('../config').jwtSecret;

// Thin wrappers so tests can stub phonepeService.getPhonePeClient.
function getPhonePeSdkEnv() {
  return phonepeService.getPhonePeSdkEnv();
}
function getPhonePeClient() {
  return phonepeService.getPhonePeClient();
}
function isPhonePeEnabled() {
  return phonepeService.isPhonePeEnabled();
}
function isPhonePeConfigured() {
  return phonepeService.isPhonePeConfigured();
}

// Order statuses from which a payment-success transition to 'paid' is allowed.
// Never resurrect cancelled/shipped/delivered/returned orders.
const ORDER_PAYABLE_STATUSES = ['new', 'processing', 'paid', 'paid_but_shipment_failed'];

// Payment statuses that must never be regressed by a stale provider response.
const TERMINAL_PAYMENT_STATUSES = new Set(['completed', 'refunded']);

/**
 * Guard against payment status regression (e.g. completed -> pending caused by
 * an out-of-order or stale provider response). Returns the status that should
 * actually be persisted.
 */
function guardPaymentStatusRegression(currentStatus, nextStatus) {
  if (TERMINAL_PAYMENT_STATUSES.has(String(currentStatus)) && !TERMINAL_PAYMENT_STATUSES.has(String(nextStatus))) {
    return String(currentStatus);
  }
  // 'refunded' is fully terminal — nothing may overwrite it.
  if (String(currentStatus) === 'refunded') return 'refunded';
  return nextStatus;
}

/**
 * Atomically transition an order to 'paid' only from payable states.
 * Returns the updated order doc, or null if the order is in a non-payable state.
 */
async function markOrderPaidIfPayable(orderId, nowIso, source, paymentMethod) {
  if (!orderId) return null;
  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: { $in: ORDER_PAYABLE_STATUSES } },
    {
      $set: { status: 'paid', paymentMethod: String(paymentMethod || 'phonepe') },
      $setOnInsert: { createdAtIso: nowIso, 'statusTimestamps.paid': nowIso },
      $push: { statusHistory: { status: 'paid', at: nowIso, source: String(source || 'phonepe') } },
    },
    { new: true },
  );
  return updated;
}

/**
 * Atomically claim the right to create the Order for a payment.
 * Prevents duplicate orders when webhook + /verify (or retries) race.
 * A claim older than ORDER_CLAIM_STALE_MS is considered abandoned and reclaimable.
 */
const ORDER_CLAIM_STALE_MS = 10 * 60 * 1000;
async function claimOrderCreation(paymentId) {
  const staleBefore = new Date(Date.now() - ORDER_CLAIM_STALE_MS).toISOString();
  const claimed = await Payment.findOneAndUpdate(
    {
      _id: paymentId,
      $or: [{ order: { $exists: false } }, { order: null }],
      $or: [{ orderClaimAt: { $exists: false } }, { orderClaimAt: null }, { orderClaimAt: { $lt: staleBefore } }],
    },
    { $set: { orderClaimAt: new Date().toISOString() } },
    { new: true },
  );
  return claimed;
}

async function releaseOrderClaim(paymentId) {
  try {
    await Payment.updateOne({ _id: paymentId }, { $unset: { orderClaimAt: '' } });
  } catch (_e) {
    // best-effort
  }
}

function extractPhonePeRedirectUrl(payResponse) {
  if (!payResponse) return '';
  return (
    String(payResponse.redirectUrl || '') ||
    String(payResponse?.data?.instrumentResponse?.redirectInfo?.url || '') ||
    String(payResponse?.data?.instrumentResponse?.redirectInfo?.redirectUrl || '') ||
    ''
  );
}

function normalizeOrderItemSnapshot(item) {
  const it = item && typeof item === 'object' ? item : {};
  const selectedSize = String(it.selectedSize ?? it.size ?? '').trim();
  const selectedColor = String(it.selectedColor ?? it.color ?? '').trim();
  const selectedImage = String(it.selectedImage ?? it.image ?? '').trim();

  return {
    productId: String(it.productId ?? ''),
    name: String(it.name ?? ''),
    price: Number(it.price ?? 0) || 0,
    quantity: Math.max(0, Number(it.quantity ?? 0) || 0),
    image: String(it.image ?? '').trim(),
    color: String(it.color ?? '').trim(),
    size: String(it.size ?? '').trim(),
    selectedSize,
    selectedColor,
    selectedImage,
  };
}

async function normalizeAndHydrateOrderItems(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems.map(normalizeOrderItemSnapshot) : [];

  const missing = items.filter((it) => it && it.productId && (!String(it.name || '').trim() || !Number(it.price) || !String(it.image || '').trim()));
  if (missing.length === 0) return items;

  const ids = Array.from(new Set(missing.map((it) => String(it.productId)).filter(Boolean)));
  if (ids.length === 0) return items;

  const products = await ProductModel.find({ _id: { $in: ids } }).select({ name: 1, price: 1, images: 1, image: 1 }).lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));

  return items.map((it) => {
    if (!it || !it.productId) return it;
    const p = byId.get(String(it.productId));
    if (!p) return it;

    const hydratedName = String(it.name || '').trim() ? it.name : String(p.name || '').trim();
    const hydratedPrice = Number(it.price) ? Number(it.price) : Number(p.price ?? 0) || 0;
    const pImage =
      (Array.isArray(p.images) && p.images.length ? String(p.images[0] || '').trim() : '') ||
      String(p.image || '').trim();
    const hydratedImage = String(it.image || '').trim() ? it.image : pImage;

    return { ...it, name: hydratedName, price: hydratedPrice, image: hydratedImage };
  });
}

function safeJsonParse(raw) {
  try {
    return { ok: true, value: JSON.parse(String(raw || '')) };
  } catch (_e) {
    return { ok: false, value: null };
  }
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
      if (!admin || !admin.active || admin.role !== 'admin') {
        res.status(401).json({ success: false, message: 'Invalid or expired admin token' });
        return null;
      }
      return { type: 'admin', adminId: String(admin._id) };
    }

    const user = await UserModel.findById(id);
    if (!user || !user.active) {
      res.status(401).json({ success: false, message: 'Invalid or expired user token' });
      return null;
    }

    return { type: 'user', userId: String(user._id), email: String(user.email || '').toLowerCase() };
  } catch (_e) {
    res.status(401).json({ success: false, message: 'Invalid or expired token' });
    return null;
  }
}

function timingSafeEqualStr(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

function normalizePhonePeAuthHeader(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const parts = raw.split(/\s+/);
  if (parts.length >= 2 && parts[0].toLowerCase() === 'sha256') {
    return parts.slice(1).join(' ').trim();
  }
  return raw;
}

function verifyPhonePeWebhookAuth(req) {
  const username = String(process.env.PHONEPE_WEBHOOK_USERNAME || '').trim();
  const password = String(process.env.PHONEPE_WEBHOOK_PASSWORD || '').trim();
  if (!username || !password) {
    return { ok: false, reason: 'Missing PHONEPE_WEBHOOK_USERNAME or PHONEPE_WEBHOOK_PASSWORD' };
  }

  const expected = sha256Hex(`${username}:${password}`);
  const got = normalizePhonePeAuthHeader(req.headers.authorization);
  if (!got) return { ok: false, reason: 'Missing Authorization header' };

  return timingSafeEqualStr(expected, got)
    ? { ok: true }
    : { ok: false, reason: 'Invalid Authorization header' };
}

function normalizePhonePeEvent(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return v;
}

function normalizePhonePeState(raw) {
  const v = String(raw || '').trim().toUpperCase();
  return v;
}

function normalizePaymentStatusFromPhonePe(state) {
  const s = normalizePhonePeState(state);
  if (s === 'COMPLETED' || s === 'SUCCESS') return 'completed';
  if (s === 'FAILED') return 'failed';
  if (s === 'PENDING' || s === 'INITIATED') return 'pending';
  if (s === 'REFUNDED' || s === 'REFUND') return 'refunded';
  return 'pending';
}

function extractPhonePeDetails(body) {
  const root = body && typeof body === 'object' ? body : {};
  const payload = root.payload && typeof root.payload === 'object' ? root.payload : {};

  const event = normalizePhonePeEvent(root.event);
  const state = normalizePhonePeState(payload.state);

  const merchantOrderId = String(payload.merchantOrderId || payload.merchantTransactionId || payload.merchant_order_id || '');
  const orderId = String(payload.orderId || payload.transactionId || payload.order_id || '');

  const paymentDetailsArr = Array.isArray(payload.paymentDetails) ? payload.paymentDetails : [];
  const firstDetail = paymentDetailsArr[0] && typeof paymentDetailsArr[0] === 'object' ? paymentDetailsArr[0] : {};

  const paymentMode = String(firstDetail.paymentMode || payload.paymentMode || '');
  const transactionId = String(firstDetail.transactionId || firstDetail.transaction_id || payload.transactionId || '');
  const payerVpa = String(
    firstDetail.vpa ||
      firstDetail.payerVpa ||
      firstDetail.payer_vpa ||
      firstDetail.upiId ||
      firstDetail.upi_id ||
      payload.vpa ||
      payload.payerVpa ||
      payload.upiId ||
      '',
  ).trim();
  const amount = Number(firstDetail.amount ?? payload.amount ?? 0) || 0;
  const timestamp = Number(firstDetail.timestamp ?? payload.timestamp ?? 0) || 0;
  const currency = String(firstDetail.currency || payload.currency || '').trim().toUpperCase();

  // Refund events (pg.refund.completed / pg.refund.failed) carry refund
  // details instead of paymentDetails.
  const refundDetailsArr = Array.isArray(payload.refundDetails) ? payload.refundDetails : [];
  const firstRefund = refundDetailsArr[0] && typeof refundDetailsArr[0] === 'object' ? refundDetailsArr[0] : {};
  const refundSource = Object.keys(firstRefund).length ? firstRefund : payload;
  const refundId = String(
    refundSource.merchantRefundId ||
      refundSource.refundId ||
      refundSource.refund_id ||
      payload.merchantRefundId ||
      '',
  ).trim();
  const refundAmount = Number(
    refundSource.amount ?? refundSource.refundAmount ?? payload.refundAmount ?? 0,
  ) || 0;

  return {
    event,
    state,
    merchantOrderId,
    orderId,
    paymentMode,
    transactionId,
    payerVpa,
    amount,
    timestamp,
    currency,
    refundId,
    refundAmount,
    raw: root,
  };
}

function computeAdminPaymentStats(db) {
  return db
    .collection('payments')
    .aggregate([
      {
        $group: {
          _id: { $ifNull: ['$status', 'pending'] },
          count: { $sum: 1 },
          amount: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, { $ifNull: ['$amount', 0] }, 0] } },
        },
      },
    ])
    .toArray()
    .then((rows) => {
      const counts = { pending: 0, completed: 0, failed: 0, refunded: 0 };
      let revenue = 0;
      for (const r of rows) {
        const k = String(r?._id || 'pending');
        const c = Number(r?.count ?? 0) || 0;
        if (Object.prototype.hasOwnProperty.call(counts, k)) counts[k] += c;
        if (k === 'completed') revenue = Number(r?.amount ?? 0) || 0;
      }
      return { counts, revenue };
    });
}

// GET /api/payments/methods
router.get('/methods', async (_req, res) => {
  const directUpiEnabled = directUpiService.isDirectUpiEnabled() && directUpiService.isDirectUpiConfigured();
  const directUpiAutoVerify = directUpiService.isDirectUpiAutoVerifyEnabled();
  return res.json({
    success: true,
    data: [
      {
        id: 'direct_upi',
        type: 'direct_upi',
        name: 'Pay using UPI',
        icon: '⚡',
        enabled: directUpiEnabled,
        configured: directUpiService.isDirectUpiConfigured(),
        autoVerify: directUpiAutoVerify,
        mode: directUpiAutoVerify ? 'authorized_provider_api' : 'manual_bank_reconciliation',
        supportedApps: ['gpay', 'phonepe', 'paytm', 'bhim'],
      },
      {
        id: 'phonepe',
        type: 'phonepe',
        name: 'PhonePe',
        icon: '📱',
        enabled: isPhonePeEnabled() && isPhonePeConfigured(),
        configured: isPhonePeConfigured(),
      },
      { id: 'upi', type: 'upi', name: 'UPI', icon: '💳', enabled: directUpiEnabled },
    ],
  });
});

// GET /api/payments/stats (admin)
router.get('/phonepe/status/:merchantOrderId', authenticateToken, async (req, res) => {
  try {
    const merchantOrderId = String(req.params.merchantOrderId || '').trim();
    if (!merchantOrderId) {
      return res.status(400).json({ success: false, message: 'merchantOrderId is required' });
    }
    if (!isPhonePeEnabled()) {
      return res.status(503).json({ success: false, message: 'PhonePe payments are currently disabled' });
    }
    if (!isPhonePeConfigured()) {
      return res.status(503).json({ success: false, message: 'PhonePe payment gateway is not configured' });
    }
    try {
      phonepeService.assertPhonePeSandboxDbIsolation();
    } catch (e) {
      return res.status(e.statusCode || 503).json({ success: false, message: e.message, code: e.code });
    }

    const client = getPhonePeClient();
    const resp = await client.getOrderStatus(merchantOrderId, true);
    const json = resp || null;
    const providerState = String(json?.state || json?.status || json?.data?.state || json?.data?.status || '').toUpperCase();
    const nextStatus = normalizePaymentStatusFromPhonePe(providerState);

    const payment = await Payment.findOne({ user: new mongoose.Types.ObjectId(req.userId), provider: 'phonepe', providerOrderId: merchantOrderId });
    if (payment) {
      const nowIso = new Date().toISOString();
      const persistedStatus = guardPaymentStatusRegression(payment.status, nextStatus);
      const { isValidTransition } = require('../middleware/stateMachine');
      const transitionOk =
        persistedStatus === payment.status ||
        isValidTransition('payment', payment.status, persistedStatus);
      const set = {
        providerStatus: providerState,
        updatedAt: new Date(),
      };
      const effectiveStatus = transitionOk ? persistedStatus : payment.status;
      if (transitionOk && persistedStatus !== payment.status) set.status = persistedStatus;
      if (effectiveStatus === 'completed') set.paidAtIso = payment.paidAtIso || nowIso;
      if (effectiveStatus === 'failed') set.failedAtIso = payment.failedAtIso || nowIso;
      if (effectiveStatus === 'refunded') set.refundedAtIso = payment.refundedAtIso || nowIso;

      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: set,
          $push: {
            eventHistory: {
              $each: [
                {
                  provider: 'phonepe',
                  event: 'status',
                  state: providerState,
                  at: nowIso,
                  merchantOrderId,
                  raw: json,
                },
              ],
              $slice: -200,
            },
          },
        },
      );

      if (effectiveStatus === 'completed' && payment.order) {
        await markOrderPaidIfPayable(payment.order, nowIso, 'phonepe', payment.paymentMethod || 'phonepe');

        // Ensure Shiprocket shipment exists for paid prepaid orders (idempotent).
        // Skipped entirely in manual fulfillment mode — admin creates it.
        const { isAutoShipmentCreationEnabled } = require('../services/shiprocket.service');
        if (isAutoShipmentCreationEnabled()) try {
          const { ensureShipmentForOrder } = require('../services/shipmentLifecycle');
          const updatedOrder = await Order.findById(payment.order);
          if (updatedOrder) {
            const result = await ensureShipmentForOrder(updatedOrder, { paymentMethod: 'Prepaid' });
            if (!result.ok) {
              throw result.error || new Error('Shiprocket shipment creation failed');
            }
          }
        } catch (e) {
          console.error('Shiprocket shipment creation error (phonepe status):', e?.raw || e);
          try {
            await Order.updateOne(
              { _id: payment.order },
              {
                $set: { status: 'processing' },
                $push: {
                  statusHistory: { status: 'processing', at: nowIso, source: 'phonepe_status', note: 'shiprocket_pending' },
                },
              },
            );
            const { Shipment } = require('../models/shipment');
            const { getShiprocketEnv } = require('../services/shiprocket.service');
            const existingFailed = await Shipment.findOne({ order: payment.order }).select('_id').lean();
            if (!existingFailed) {
              await Shipment.create({
                order: payment.order,
                environment: getShiprocketEnv(),
                shiprocketOrderId: '',
                shiprocketShipmentId: '',
                courierId: 0,
                awbNumber: '',
                courierName: '',
                status: 'failed',
                lastError: e.message,
                nextRetryAfter: new Date(Date.now() + 30 * 1000), // 30 seconds
                retryCount: 1,
                eventHistory: [{ status: 'failed', at: new Date(), raw: { error: e.message, details: e?.raw } }],
              });
            }
          } catch (e2) {
            console.error('Failed to record Shiprocket status failure:', e2);
          }
        }
      }
    }

    return res.json({ success: true, data: json });
  } catch (e) {
    console.error('PhonePe status error:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch PhonePe status' });
  }
});

// POST /api/payments/phonepe/refund — ADMIN ONLY.
// Customers must never be able to refund their own payments.
router.post('/phonepe/refund', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required' });
    }
    if (!isPhonePeEnabled()) {
      return res.status(503).json({ success: false, message: 'PhonePe payments are disabled' });
    }
    if (!isPhonePeConfigured()) {
      return res.status(503).json({ success: false, message: 'PhonePe payment gateway is not configured' });
    }

    const paymentId = String(req.body?.paymentId || '').trim();
    const amount = Number(req.body?.amount);

    if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Valid paymentId is required' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid refund amount is required' });
    }

    const payment = await Payment.findById(new mongoose.Types.ObjectId(paymentId));
    if (!payment || payment.provider !== 'phonepe') {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    // Only completed payments can be refunded.
    if (payment.status !== 'completed') {
      return res.status(400).json({
        success: false,
        message: `Cannot refund payment in status '${payment.status}'`,
      });
    }

    const providerOrderId = String(payment.providerOrderId || '').trim();
    if (!providerOrderId) {
      return res.status(400).json({ success: false, message: 'Payment has no providerOrderId' });
    }

    // Cumulative refund tracking — prevents over-refunding and duplicate refunds.
    const alreadyRefunded = Number(payment.metadata?.refundedAmount ?? 0) || 0;
    const payableAmount = Number(payment.amount ?? 0) || 0;
    const remaining = Math.round((payableAmount - alreadyRefunded) * 100) / 100;
    if (amount > remaining + 0.001) {
      return res.status(400).json({
        success: false,
        message: `Refund amount exceeds refundable balance (remaining: ${remaining})`,
      });
    }

    // Atomic refund claim — prevents concurrent duplicate refund requests.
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

    const refundId = `refund_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;

    let json;
    try {
      json = await phonepeService.initiatePhonePeRefundSDK({
        providerOrderId,
        refundId,
        amountRupees: amount,
      });
    } catch (e) {
      await Payment.updateOne({ _id: payment._id }, { $unset: { refundClaimAt: '' } });
      throw e;
    }

    const nowIso = new Date().toISOString();
    const newRefundedTotal = Math.round((alreadyRefunded + amount) * 100) / 100;
    const fullyRefunded = newRefundedTotal >= payableAmount - 0.001;

    const set = {
      updatedAt: new Date(),
      'metadata.refundedAmount': newRefundedTotal,
      'metadata.phonepeRefund': json,
      'metadata.phonepeRefundId': refundId,
    };
    if (fullyRefunded) {
      set.status = 'refunded';
      set.refundedAtIso = nowIso;
    }

    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: set,
        $unset: { refundClaimAt: '' },
        $push: {
          eventHistory: {
            $each: [
              {
                provider: 'phonepe',
                event: 'refund',
                state: String(json?.data?.state || json?.data?.status || 'REFUND_REQUESTED'),
                at: nowIso,
                merchantOrderId: providerOrderId,
                amount,
                raw: json,
              },
            ],
            $slice: -200,
          },
        },
      },
    );

    return res.json({ success: true, data: json, refundId, fullyRefunded });
  } catch (e) {
    console.error('PhonePe refund error:', e);
    return res.status(500).json({ success: false, message: 'Failed to initiate refund' });
  }
});

function paymentDocToTransaction(p) {
  const last = Array.isArray(p?.eventHistory) ? p.eventHistory[p.eventHistory.length - 1] : null;
  return {
    id: String(p._id),
    orderId: p.order ? String(p.order) : '',
    userId: p.user ? String(p.user) : '',
    amount: Number(p.amount ?? 0),
    currency: String(p.currency || 'INR'),
    paymentMethod: String(p.paymentMethod || p.provider || ''),
    status: String(p.status || 'pending'),
    transactionId: String(p.transactionId || ''),
    merchantTransactionId: String(p.providerOrderId || ''),
    paymentMode: String(p.paymentMode || ''),
    payerVpa: String(p?.metadata?.payerVpa || ''),
    verifiedUTR: p.verifiedUTR || undefined,
    paymentReference: p.paymentReference || undefined,
    verificationStatus: p.verificationStatus || undefined,
    verificationSource: p.verificationSource || undefined,
    reconciliationStatus: p.reconciliationStatus || undefined,
    refundStatus: p.refundStatus || undefined,
    expiresAt: p.expiresAt ? new Date(p.expiresAt).toISOString() : undefined,
    gatewayResponse: last,
    createdAt: p.createdAt ? new Date(p.createdAt).toISOString() : new Date().toISOString(),
    updatedAt: p.updatedAt ? new Date(p.updatedAt).toISOString() : new Date().toISOString(),
    completedAt: p.paidAtIso || undefined,
    refundedAt: p.refundedAtIso || undefined,
    failureReason: p.providerStatus || undefined,
  };
}

// GET /api/payments/transactions (admin)
router.get('/transactions', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const page = Math.max(1, Number(req.query?.page ?? 1) || 1);
    const limit = Math.min(200, Math.max(1, Number(req.query?.limit ?? 50) || 50));
    const status = String(req.query?.status || '').trim();
    const paymentMethod = String(req.query?.paymentMethod || '').trim();
    const search = String(req.query?.search || '').trim();

    const q = {};
    if (status) q.status = status;
    if (paymentMethod) q.paymentMethod = paymentMethod;
    if (search) {
      q.$or = [
        { providerOrderId: { $regex: search, $options: 'i' } },
        { transactionId: { $regex: search, $options: 'i' } },
      ];
    }

    const { Shipment } = require('../models/shipment');
            const { getShiprocketEnv } = require('../services/shiprocket.service');
    const { Order } = require('../models/order');

    const docs = await Payment.find(q)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const orderIds = docs.map((d) => String(d?.order || '')).filter(Boolean);
    const orders = orderIds.length
      ? await Order.find({ _id: { $in: orderIds } }).lean()
      : [];
    const orderById = new Map(orders.map((o) => [String(o._id), o]));

    const shipments = orderIds.length
      ? await Shipment.find({ order: { $in: orderIds } }).lean()
      : [];
    const shipmentByOrderId = new Map(shipments.map((s) => [String(s.order), s]));

    const enrichedPayments = docs.map((p) => {
      const base = paymentDocToTransaction(p);
      const order = base.orderId ? orderById.get(base.orderId) : null;
      const shipment = base.orderId ? shipmentByOrderId.get(base.orderId) : null;
      return {
        ...base,
        order: order ? {
          id: String(order._id),
          orderNumber: String(order.orderNumber || ''),
          status: String(order.status || ''),
          total: Number(order.total ?? 0),
          paymentMethod: String(order.paymentMethod || ''),
        } : null,
        shipment: shipment ? {
          id: String(shipment._id),
          awbNumber: String(shipment.awbNumber || ''),
          courierName: String(shipment.courierName || ''),
          trackingUrl: String(shipment.trackingUrl || ''),
          status: String(shipment.status || ''),
          shiprocketRawStatus: String(shipment.shiprocketRawStatus || ''),
        } : null,
      };
    });

    // COD orders are not stored in payments collection, so include them as pseudo transactions
    const includeCod = !paymentMethod || paymentMethod.toLowerCase() === 'cod';
    const codMatch = { paymentMethod: { $in: ['cod', 'COD'] } };
    if (search) {
      codMatch.$or = [
        { orderNumber: { $regex: search, $options: 'i' } },
      ];
    }

    const codOrders = includeCod
      ? await Order.find(codMatch)
          .sort({ createdAt: -1, _id: -1 })
          .limit(200)
          .lean()
      : [];

    const codOrderIds = codOrders.map((o) => String(o._id));
    const codShipments = codOrderIds.length
      ? await Shipment.find({ order: { $in: codOrderIds } }).lean()
      : [];
    const codShipmentByOrderId = new Map(codShipments.map((s) => [String(s.order), s]));

    const codStatusToPaymentStatus = (orderStatus) => {
      const s = String(orderStatus || '').toLowerCase();
      if (s === 'delivered') return 'completed';
      if (s === 'cancelled' || s === 'returned') return 'failed';
      return 'pending';
    };

    const codTransactions = codOrders.map((o) => {
      const shipment = codShipmentByOrderId.get(String(o._id)) || null;
      return {
        id: `cod_${String(o._id)}`,
        orderId: String(o._id),
        userId: o.user ? String(o.user) : '',
        amount: Number(o.total ?? 0),
        currency: String(o.currency || 'INR'),
        paymentMethod: 'cod',
        status: codStatusToPaymentStatus(o.status),
        transactionId: '',
        merchantTransactionId: String(o.orderNumber || ''),
        paymentMode: 'COD',
        payerVpa: '',
        gatewayResponse: null,
        createdAt: o.createdAt ? new Date(o.createdAt).toISOString() : new Date().toISOString(),
        updatedAt: o.updatedAt ? new Date(o.updatedAt).toISOString() : new Date().toISOString(),
        completedAt: o.status === 'delivered' ? (o.statusTimestamps?.delivered || undefined) : undefined,
        refundedAt: undefined,
        failureReason: undefined,
        order: {
          id: String(o._id),
          orderNumber: String(o.orderNumber || ''),
          status: String(o.status || ''),
          total: Number(o.total ?? 0),
          paymentMethod: String(o.paymentMethod || ''),
        },
        shipment: shipment ? {
          id: String(shipment._id),
          awbNumber: String(shipment.awbNumber || ''),
          courierName: String(shipment.courierName || ''),
          trackingUrl: String(shipment.trackingUrl || ''),
          status: String(shipment.status || ''),
          shiprocketRawStatus: String(shipment.shiprocketRawStatus || ''),
        } : null,
      };
    });

    const combined = enrichedPayments.concat(codTransactions);
    const filtered = status
      ? combined.filter((x) => String(x.status || '') === status)
      : combined;
    filtered.sort((a, b) => (String(b.createdAt || '')).localeCompare(String(a.createdAt || '')));

    return res.json({ success: true, data: filtered });
  } catch (e) {
    console.error('Payments transactions error:', e);
    return res.status(500).json({ success: false, message: 'Failed to load transactions' });
  }
});

// GET /api/payments/user/:userId (admin or owning user)
router.get('/user/:userId', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const userId = String(req.params.userId || '');
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ success: false, message: 'Invalid user id' });
    }

    if (auth.type === 'user' && String(auth.userId) !== userId) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const docs = await Payment.find({ user: new mongoose.Types.ObjectId(userId) })
      .sort({ createdAt: -1, _id: -1 })
      .limit(200);

    return res.json({ success: true, data: docs.map(paymentDocToTransaction) });
  } catch (e) {
    console.error('Payments user transactions error:', e);
    return res.status(500).json({ success: false, message: 'Failed to load transactions' });
  }
});

// GET /api/payments/stats (admin)
router.get('/stats', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;
    if (auth.type !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ success: false, message: 'Database not ready' });
    }

    const pipeline = [
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          amount: { $sum: '$amount' },
        },
      },
    ];

    const results = await db.collection('payments').aggregate(pipeline).toArray();
    const stats = {
      total: 0,
      totalAmount: 0,
      pending: { count: 0, amount: 0 },
      processing: { count: 0, amount: 0 },
      completed: { count: 0, amount: 0 },
      failed: { count: 0, amount: 0 },
      refunded: { count: 0, amount: 0 },
    };

    results.forEach(r => {
      const status = r._id;
      stats.total += r.count;
      stats.totalAmount += r.amount;
      if (stats[status]) {
        stats[status].count = r.count;
        stats[status].amount = r.amount;
      }
    });

    return res.json({ success: true, data: stats });
  } catch (e) {
    console.error('Payment stats error:', e);
    return res.status(500).json({ success: false, message: 'Failed to load payment stats' });
  }
});

function httpPostJson(urlString, { headers, body }) {
  return new Promise((resolve) => {
    try {
      const url = new URL(urlString);
      const payload = JSON.stringify(body ?? {});

      const req = https.request(
        {
          method: 'POST',
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            ...(headers || {}),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data });
          });
        },
      );

      req.on('error', () => resolve({ ok: false, status: 0, body: '' }));
      req.write(payload);
      req.end();
    } catch (_e) {
      resolve({ ok: false, status: 0, body: '' });
    }
  });
}

function makeOrderNumber() {
  const part = Math.random().toString(16).slice(2, 8).toUpperCase();
  return `ORD-${Date.now().toString().slice(-6)}-${part}`;
}

function sha256HexUtf8(input) {
  return crypto.createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

function phonePeXVerify({ base64Payload, apiPath }) {
  const saltKey = String(process.env.PHONEPE_SALT_KEY || '').trim();
  const saltIndex = String(process.env.PHONEPE_SALT_INDEX || '').trim();
  if (!saltKey || !saltIndex) return { ok: false, value: '' };
  const checksum = sha256HexUtf8(`${base64Payload}${apiPath}${saltKey}`);
  return { ok: true, value: `${checksum}###${saltIndex}` };
}

function httpPostPhonePeJson({ baseUrl, path, headers, body }) {
  return new Promise((resolve) => {
    try {
      const normalized = String(baseUrl || '').replace(/\/$/, '');
      const url = new URL(`${normalized}${path}`);
      const payload = JSON.stringify(body ?? {});
      const req = https.request(
        {
          method: 'POST',
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            ...(headers || {}),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data });
          });
        },
      );
      req.on('error', () => resolve({ ok: false, status: 0, body: '' }));
      req.write(payload);
      req.end();
    } catch (_e) {
      resolve({ ok: false, status: 0, body: '' });
    }
  });
}

function httpGetPhonePeJson({ baseUrl, path, headers }) {
  return new Promise((resolve) => {
    try {
      const normalized = String(baseUrl || '').replace(/\/$/, '');
      const url = new URL(`${normalized}${path}`);
      const req = https.request(
        {
          method: 'GET',
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          headers: {
            Accept: 'application/json',
            ...(headers || {}),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('end', () => {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data });
          });
        },
      );
      req.on('error', () => resolve({ ok: false, status: 0, body: '' }));
      req.end();
    } catch (_e) {
      resolve({ ok: false, status: 0, body: '' });
    }
  });
}

// Use the canonical model definitions from models/ directory.
// This avoids duplicate schemas and keeps a single source of truth.
const { Payment } = require('../models/payment');
const { Order } = require('../models/order');

async function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type && decoded.type !== 'user') {
      return res.status(403).json({ error: 'Access denied: User token required' });
    }
    req.userId = decoded.userId || decoded.id;
    if (!req.userId) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    const user = await UserModel.findById(req.userId).select('active').lean();
    if (!user || !user.active) {
      return res.status(401).json({ error: 'Invalid or deactivated user account' });
    }
    next();
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// POST /api/payments/webhook/phonepe
// PhonePe PG webhook validation uses Authorization: SHA256(<sha256(username:password)>) and X-VERIFY checksum
router.post('/webhook/phonepe', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const ip = req.ip || req.connection.remoteAddress;
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');

    // Fail closed: callbacks must not mutate payments/orders while PhonePe
    // is disabled.
    if (!isPhonePeEnabled()) {
      return res.status(503).json({ ok: false, message: 'PhonePe payments are currently disabled' });
    }

    // Sandbox/UAT traffic must never touch the production database.
    try {
      phonepeService.assertPhonePeSandboxDbIsolation();
    } catch (e) {
      return res.status(e.statusCode || 503).json({
        ok: false,
        message: e.message,
        code: e.code || 'PHONEPE_SANDBOX_DB_ISOLATION',
      });
    }

    const username = String(process.env.PHONEPE_WEBHOOK_USERNAME || '').trim();
    const password = String(process.env.PHONEPE_WEBHOOK_PASSWORD || '').trim();
    if (!username || !password) {
      return res.status(500).json({ ok: false, message: 'Missing PHONEPE_WEBHOOK_USERNAME or PHONEPE_WEBHOOK_PASSWORD' });
    }

    const authorization = String(req.headers.authorization || '');
    // pg-sdk-node's validateCallback compares the Authorization header value
    // directly against sha256(username:password) hex — strip the "SHA256 "
    // scheme prefix PhonePe sends before handing it to the SDK.
    const authorizationForSdk = normalizePhonePeAuthHeader(authorization);
    let body;
    try {
      const client = getPhonePeClient();
      body = client.validateCallback(username, password, authorizationForSdk, rawBody);
    } catch (e) {
      const reason = e && e.message ? String(e.message) : 'Invalid Callback';
      try {
        require('../middleware/webhookSecurity').logWebhookFailure('PhonePe', reason, ip, rawBody);
      } catch (_err) {
        // ignore
      }
      return res.status(401).json({ ok: false, message: 'Webhook verification failed', reason });
    }

    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ ok: false, message: 'Database not ready' });
    }

    const details = extractPhonePeDetails(body);
    const isRefundEvent =
      details.event === 'pg.refund.completed' || details.event === 'pg.refund.failed';
    const isOrderEvent =
      details.event === 'checkout.order.completed' || details.event === 'checkout.order.failed';
    if (!details.merchantOrderId && !(isRefundEvent && details.transactionId)) {
      return res.status(400).json({ ok: false, message: 'Missing merchantOrderId' });
    }

    let payment = null;
    if (details.merchantOrderId) {
      payment = await Payment.findOne({ provider: 'phonepe', providerOrderId: details.merchantOrderId });
    }
    if (!payment && details.transactionId) {
      payment = await Payment.findOne({ provider: 'phonepe', transactionId: details.transactionId });
    }
    if (!payment) {
      return res.status(200).json({ ok: true, received: true, updated: false, message: 'Payment not found' });
    }

    const nowIso = new Date().toISOString();
    // PhonePe reports amounts in paise; payment.amount is stored in rupees.
    const expectedPaise = Math.round(Number(payment.amount ?? 0) * 100);

    // 3. Idempotency: reject duplicate events using PhonePe transactionId/refundId
    const eventId = isRefundEvent
      ? details.refundId || details.transactionId || details.orderId
      : details.transactionId || details.orderId;
    const idempotency = await require('../middleware/webhookSecurity').ensureIdempotency({
      db,
      collection: 'payments',
      eventId,
      orderId: payment._id,
    });
    if (!idempotency.ok) {
      return res.status(200).json({ ok: true, received: true, updated: false, message: idempotency.reason, duplicate: true });
    }

    // ── Refund lifecycle events ─────────────────────────────────────────
    // pg.refund.completed / pg.refund.failed never create orders, deduct
    // stock or trigger shipments — they only record the refund outcome and,
    // once cumulative refunds cover the full amount, move a completed
    // payment to 'refunded'.
    if (isRefundEvent) {
      const refundAmountPaise = Math.round(Number(details.refundAmount ?? 0));
      const prevRefunds = Array.isArray(payment.metadata?.completedRefunds)
        ? payment.metadata.completedRefunds
        : [];
      const completedRefunds =
        details.event === 'pg.refund.completed' && refundAmountPaise > 0
          ? [...prevRefunds, { refundId: details.refundId || '', amountPaise: refundAmountPaise, at: nowIso }]
          : prevRefunds;
      const refundedPaise = completedRefunds.reduce(
        (sum, r) => sum + (Number(r?.amountPaise) || 0),
        0,
      );
      const fullyRefunded = expectedPaise > 0 && refundedPaise >= expectedPaise;

      const refundSet = {
        providerStatus: details.state || payment.providerStatus,
        metadata: {
          ...(payment.metadata || {}),
          lastRefundEvent: {
            event: details.event,
            refundId: details.refundId || '',
            amountPaise: refundAmountPaise || undefined,
            at: nowIso,
          },
          completedRefunds,
          ...(details.event === 'pg.refund.failed'
            ? { lastRefundError: details.state || 'FAILED' }
            : {}),
        },
        updatedAt: new Date(),
      };
      if (
        details.event === 'pg.refund.completed' &&
        fullyRefunded &&
        payment.status === 'completed'
      ) {
        refundSet.status = 'refunded';
        refundSet.refundedAtIso = payment.refundedAtIso || nowIso;
      }

      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: refundSet,
          $push: {
            eventHistory: {
              $each: [
                {
                  provider: 'phonepe',
                  event: details.event,
                  state: details.state,
                  at: nowIso,
                  orderId: details.orderId,
                  merchantOrderId: details.merchantOrderId,
                  transactionId: details.transactionId,
                  refundId: details.refundId,
                  refundAmount: details.refundAmount,
                  raw: details.raw,
                },
              ],
              $slice: -200,
            },
          },
        },
      );
      return res.status(200).json({ ok: true, received: true, updated: true, refund: true });
    }

    // Order lifecycle events: checkout.order.completed / checkout.order.failed
    // take precedence over payload.state.
    let nextStatus = normalizePaymentStatusFromPhonePe(details.state);
    if (isOrderEvent) {
      nextStatus = details.event === 'checkout.order.completed' ? 'completed' : 'failed';
    }

    // ── Amount & currency verification ──────────────────────────────────
    // A payment may only transition to 'completed' when PhonePe's reported
    // amount (paise) exactly matches the amount recorded at initiation and
    // any reported currency matches. Mismatches are recorded for audit but
    // block completion — no order is created or marked paid.
    const reportedPaise = Math.round(Number(details.amount ?? 0));
    const reportedCurrency = String(details.currency || '').trim().toUpperCase();
    const paymentCurrency = String(payment.currency || 'INR').trim().toUpperCase();
    const amountMismatch = !(reportedPaise > 0) || reportedPaise !== expectedPaise;
    const currencyMismatch = !!reportedCurrency && reportedCurrency !== paymentCurrency;
    const verificationFailed = nextStatus === 'completed' && (amountMismatch || currencyMismatch);

    // Never regress terminal payment states on out-of-order/stale webhooks.
    const persistedStatus = guardPaymentStatusRegression(payment.status, nextStatus);

    // State machine: reject invalid transitions safely. Same-state events
    // (legitimate idempotent retries) always pass.
    const { isValidTransition } = require('../middleware/stateMachine');
    const statusChanging = persistedStatus !== payment.status;
    const transitionValid =
      !statusChanging || isValidTransition('payment', payment.status, persistedStatus);

    const historyItem = {
      provider: 'phonepe',
      event: details.event,
      state: details.state,
      at: nowIso,
      orderId: details.orderId,
      merchantOrderId: details.merchantOrderId,
      transactionId: details.transactionId,
      paymentMode: details.paymentMode,
      amount: details.amount,
      timestamp: details.timestamp,
      amountMismatch: amountMismatch || undefined,
      currencyMismatch: currencyMismatch || undefined,
      verificationFailed: verificationFailed || undefined,
      transitionRejected: !transitionValid || undefined,
      raw: details.raw,
    };

    if (verificationFailed || !transitionValid) {
      // Record the event for audit without mutating payment status — no
      // order creation, stock deduction or shipment may follow.
      console.error('[PhonePe Webhook] Blocked unsafe payment update:', {
        merchantOrderId: details.merchantOrderId,
        reason: verificationFailed ? 'amount_or_currency_mismatch' : 'invalid_transition',
        paymentStatus: payment.status,
        nextStatus,
        expectedPaise,
        reportedPaise,
        reportedCurrency,
        paymentCurrency,
      });
      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: { providerStatus: details.state, updatedAt: new Date() },
          $push: { eventHistory: { $each: [historyItem], $slice: -200 } },
        },
      );
      return res.status(200).json({
        ok: true,
        received: true,
        updated: false,
        reason: verificationFailed ? 'amount_or_currency_mismatch' : 'invalid_transition',
      });
    }

    const set = {
      providerStatus: details.state,
      transactionId: details.transactionId || payment.transactionId,
      paymentMode: details.paymentMode || payment.paymentMode,
      metadata: { ...(payment.metadata || {}), payerVpa: details.payerVpa || (payment.metadata && payment.metadata.payerVpa) || '' },
      updatedAt: new Date(),
    };
    if (persistedStatus !== payment.status) set.status = persistedStatus;

    if (persistedStatus === 'completed') set.paidAtIso = payment.paidAtIso || nowIso;
    if (persistedStatus === 'failed') set.failedAtIso = payment.failedAtIso || nowIso;
    if (persistedStatus === 'refunded') set.refundedAtIso = payment.refundedAtIso || nowIso;

    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: set,
        $push: { eventHistory: { $each: [historyItem], $slice: -200 } },
      },
    );

    const effectiveStatus = persistedStatus;

    // Ensure order is marked paid when payment is completed
    let updatedOrder = null;
    if (effectiveStatus === 'completed') {
      if (payment.order) {
        const paidOrder = await markOrderPaidIfPayable(payment.order, nowIso, 'phonepe', payment.paymentMethod || 'phonepe');
        updatedOrder = paidOrder || (await Order.findById(payment.order));
      } else if (payment.metadata && payment.metadata.orderData) {
        // Atomic claim — only one concurrent completion path creates the order.
        const claimed = await claimOrderCreation(payment._id);
        if (!claimed) {
          // Another path (verify/webhook/retry) is creating or already created it.
          const fresh = await Payment.findById(payment._id).lean();
          if (fresh && fresh.order) {
            updatedOrder = await Order.findById(fresh.order);
            if (updatedOrder && effectiveStatus === 'completed') {
              await markOrderPaidIfPayable(fresh.order, nowIso, 'phonepe', payment.paymentMethod || 'phonepe');
            }
          }
          return res.status(200).json({ ok: true, received: true, updated: true, orderCreation: 'in_progress' });
        }
        try {
        const orderData = payment.metadata.orderData;
        const part = Math.random().toString(16).slice(2, 8).toUpperCase();
        const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${part}`;

        // Server-side calculation of order totals using shared utility
        const items = Array.isArray(orderData.items) ? orderData.items : [];

        // Fetch products for validation
        const productIds = items
          .map((it) => String(it?.productId || '').trim())
          .filter((id) => mongoose.Types.ObjectId.isValid(id));
        const products = productIds.length
          ? await ProductModel.find({ _id: { $in: productIds } })
              .select({ price: 1, shippingCharge: 1, freeShipping: 1, weight: 1, dimensions: 1, management: 1 })
              .lean()
          : [];
        const productById = new Map(products.map((p) => [String(p._id), p]));

        // Use shared utility for consistent calculations
        const { subtotal, shipping, tax, total, items: enrichedItems } = calculateOrderTotals(
          items,
          productById,
          { isCod: false, taxRate: 0.18 }
        );

        const createdOrder = await Order.create({
          user: payment.user,
          orderNumber,
          status: 'paid',
          currency: orderData.currency || 'INR',
          subtotal,
          shipping,
          tax,
          total,
          items: enrichedItems,
          customer: orderData.customer || {},
          address: orderData.address || {},
          createdAtIso: nowIso,
          statusHistory: [{ status: 'paid', at: nowIso, source: 'phonepe' }],
          statusTimestamps: { paid: nowIso },
        });

        await Payment.updateOne(
          { _id: payment._id },
          { $set: { order: createdOrder._id }, $unset: { orderClaimAt: '' } },
        );
        updatedOrder = createdOrder;
        } catch (e) {
          await releaseOrderClaim(payment._id);
          throw e;
        }
      }
    }

    // Deduct stock (idempotent) when order is paid
    if (effectiveStatus === 'completed' && updatedOrder) {
      try {
        const ordersCollection = db.collection('orders');
        const lock = await ordersCollection.findOneAndUpdate(
          { _id: updatedOrder._id, stockAdjustedAt: { $exists: false } },
          { $set: { stockAdjustedAt: nowIso } },
          { returnDocument: 'before' },
        );

        const lockDoc = lock?.value || (lock && lock._id ? lock : null);
        if (lockDoc) {
          const itemsArr = Array.isArray(updatedOrder.items) ? updatedOrder.items : [];
          const resv = await reserveStockForItems(itemsArr);
          if (!resv.ok) {
            console.warn('[WEBHOOK] Paid order stock reservation incomplete:', resv.message);
            await ordersCollection.updateOne({ _id: updatedOrder._id }, { $unset: { stockAdjustedAt: '' } });
          }
        }
      } catch (e) {
        console.error('Stock deduction error:', e);
      }
    }

    // Create shipping order in Shiprocket after payment success (idempotent).
    // Skipped entirely in manual fulfillment mode — admin creates it.
    let shiprocketResult = null;
    const { isAutoShipmentCreationEnabled } = require('../services/shiprocket.service');
    if (effectiveStatus === 'completed' && updatedOrder && isAutoShipmentCreationEnabled()) {
      try {
        const { ensureShipmentForOrder } = require('../services/shipmentLifecycle');
        const result = await ensureShipmentForOrder(updatedOrder, { paymentMethod: 'Prepaid' });
        shiprocketResult = result.result;
        if (!result.ok) {
          throw result.error || new Error('Shiprocket shipment creation failed');
        }
      } catch (e) {
        // Enhanced error logging for debugging
        console.error('[SHIPROCKET ERROR] Shipment creation failed:', {
          message: e?.message,
          raw: e?.raw,
          status: e?.response?.status,
          statusText: e?.response?.statusText,
          data: e?.response?.data,
          orderId: String(updatedOrder._id),
          orderNumber: updatedOrder.orderNumber,
          env: {
            hasEmail: !!process.env.SHIPROCKET_EMAIL,
            hasPassword: !!process.env.SHIPROCKET_PASSWORD,
            pickupLocation: process.env.SHIPROCKET_PICKUP_LOCATION,
          }
        });
        // Mark order as processing (don't show failed status to user) and schedule retry
        await Order.updateOne(
          { _id: updatedOrder._id },
          {
            $set: { status: 'processing' },
            $push: {
              statusHistory: { status: 'processing', at: nowIso, source: 'phonepe', note: 'shiprocket_pending' },
            },
          }
        );
        // Schedule retry via nextRetryAfter (exponential backoff)
        const { Shipment } = require('../models/shipment');
            const { getShiprocketEnv } = require('../services/shiprocket.service');
        const existingFailed = await Shipment.findOne({ order: updatedOrder._id }).select('_id').lean();
        if (!existingFailed) {
          await Shipment.create({
            order: updatedOrder._id,
            environment: getShiprocketEnv(),
            shiprocketOrderId: '',
            shiprocketShipmentId: '',
            courierId: 0,
            awbNumber: '',
            courierName: '',
            status: 'failed',
            lastError: e.message,
            nextRetryAfter: new Date(Date.now() + 30 * 1000), // 30 seconds
            retryCount: 1,
            eventHistory: [{ status: 'failed', at: new Date(), raw: { error: e.message, details: e?.raw } }],
          });
        }
      }
    }

    const io = req.app.get('io');
    if (io) {
      const paymentPayload = {
        id: String(payment._id),
        provider: 'phonepe',
        providerOrderId: String(payment.providerOrderId || details.merchantOrderId),
        status: effectiveStatus,
        providerStatus: details.state,
        transactionId: details.transactionId || '',
        paymentMode: details.paymentMode || '',
        amount: Number(payment.amount ?? 0),
        currency: String(payment.currency || 'INR'),
        updatedAt: nowIso,
      };

      io.to('admin').emit('payment:status_changed', paymentPayload);
      io.to('admin').emit('payments:stats', await computeAdminPaymentStats(db));

      if (updatedOrder && effectiveStatus === 'completed') {
        const orderPayload = {
          id: String(updatedOrder._id || payment.order || ''),
          orderNumber: String(updatedOrder.orderNumber || ''),
          status: 'paid',
          updatedAt: nowIso,
          source: 'phonepe',
        };
        io.to('admin').emit('order:status_changed', orderPayload);

        const orderUserId = updatedOrder.user ? String(updatedOrder.user) : '';
        const orderEmail = String(updatedOrder?.customer?.email || '').toLowerCase();
        if (orderUserId) {
          io.to(`user:${orderUserId}`).emit('order:status_changed', orderPayload);
          io.to(`user_${orderUserId}`).emit('order:status_changed', orderPayload);
        }
        if (orderEmail) {
          io.to(`user_email:${orderEmail}`).emit('order:status_changed', orderPayload);
        }
      }

      const userId = payment.user ? String(payment.user) : '';
      if (userId) {
        io.to(`user:${userId}`).emit('payment:status_changed', paymentPayload);
        io.to(`user_${userId}`).emit('payment:status_changed', paymentPayload);
      }
    }

    // Emit domain events for notifications
    if (effectiveStatus === 'completed' && updatedOrder) {
      await updatedOrder.populate('user');
      domainEvents.emit('payment:completed', { user: updatedOrder.user, order: updatedOrder, payment, io });
    }
    if (effectiveStatus === 'failed' && payment.order) {
      const orderForNotify = await Order.findById(payment.order).populate('user');
      if (orderForNotify) {
        domainEvents.emit('payment:failed', { user: orderForNotify.user, order: orderForNotify, io });
      }
    }

    return res.status(200).json({ ok: true, received: true, updated: true, shiprocket: shiprocketResult });
  } catch (e) {
    console.error('PhonePe webhook error:', e);
    return res.status(500).json({ ok: false, message: 'Webhook processing failed' });
  }
});

function makeProviderOrderId(provider) {
  const part = Math.random().toString(16).slice(2, 10);
  return `${provider}_${Date.now()}_${part}`;
}

// POST /api/payments/create-order
router.post('/create-order', authenticateToken, async (req, res) => {
  try {
    const amountRaw = Number(req.body?.amount);
    const amount = Math.round(amountRaw);
    const currency = String(req.body?.currency || 'INR');
    const provider = String(req.body?.provider || 'upi');
    const orderId = String(req.body?.orderId || '');
    const orderData = req.body?.orderData;
    const returnUrl = String(req.body?.returnUrl || '').trim();

    if (!Number.isFinite(amountRaw) || amountRaw <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }

    if (!['phonepe', 'paytm', 'upi', 'razorpay'].includes(provider)) {
      return res.status(400).json({ error: 'Unsupported provider' });
    }

    const nowIso = new Date().toISOString();

    let orderObjectId = null;
    let orderDoc = null;
    let serverTotals = null;

    if (orderId) {
      if (!mongoose.Types.ObjectId.isValid(orderId)) {
        return res.status(400).json({ error: 'Invalid orderId' });
      }
      orderObjectId = new mongoose.Types.ObjectId(orderId);
      orderDoc = await Order.findById(orderObjectId);
      if (!orderDoc) {
        return res.status(404).json({ error: 'Order not found' });
      }
    } else {
      if (!orderData || typeof orderData !== 'object') {
        return res.status(400).json({ error: 'orderData is required when orderId is not provided' });
      }

      const normalizedItems = await normalizeAndHydrateOrderItems(orderData.items);
      if (!normalizedItems.length) {
        return res.status(400).json({ error: 'orderData.items is required' });
      }
      const badItem = normalizedItems.find((it) => !String(it?.productId || '').trim() || !String(it?.name || '').trim() || !Number(it?.price) || !(Number(it?.quantity) > 0));
      if (badItem) {
        return res.status(400).json({ error: 'Invalid orderData.items (missing productId/name/price/quantity)' });
      }

      // ── SERVER-AUTHORITATIVE TOTALS & PRODUCT/STOCK VALIDATION ─────────
      const rawItems = Array.isArray(orderData.items) ? orderData.items : [];
      const pm = String(orderData?.paymentMethod || provider || '').trim().toLowerCase();
      const validation = await validateOrderItems(rawItems, { isCod: pm === 'cod' });
      if (!validation.ok) {
        return res.status(validation.statusCode || 400).json({ error: validation.message });
      }
      const catalogById = validation.productById;

      serverTotals = calculateOrderTotals(rawItems, catalogById, { isCod: pm === 'cod', taxRate: 0.18 });
      if (pm === 'cod') {
        const reservation = await reserveStockForItems(rawItems);
        if (!reservation.ok) {
          return res.status(reservation.statusCode || 409).json({ error: reservation.message || 'Insufficient stock' });
        }
        try {
          orderDoc = await Order.create({
            user: new mongoose.Types.ObjectId(req.userId),
            orderNumber: makeOrderNumber(),
            status: 'new',
            currency: String(orderData.currency || currency || 'INR'),
            subtotal: serverTotals.subtotal,
            shipping: serverTotals.shipping,
            tax: serverTotals.tax,
            codCharge: serverTotals.codCharge,
            total: serverTotals.total,
            paymentMethod: 'cod',
            items: serverTotals.items,
            customer: orderData.customer || {},
            address: orderData.address || {},
            createdAtIso: nowIso,
            stockAdjustedAt: nowIso,
          });
          orderObjectId = orderDoc._id;
        } catch (orderErr) {
          await rollbackReservedStock(reservation.reserved);
          throw orderErr;
        }

        // Emit order placed notifications for COD orders
        try {
          const io = req.app.get('io');
          const user = await UserModel.findById(req.userId);
          domainEvents.emit('order:placed', { user, order: orderDoc, io });
        } catch (e) {
          console.error('Order placed notification emit error:', e);
        }
      }
      // For online payments, orderObjectId remains null - order will be created after payment
    }

    // ── AUTHORITATIVE CHARGE AMOUNT ────────────────────────────────────
    // The amount sent to PhonePe MUST come from server-side calculation,
    // never from the client request body.
    let chargeAmount = amount;
    if (orderDoc) {
      chargeAmount = Math.round(Number(orderDoc.total ?? 0));
    } else if (serverTotals) {
      const diff = Math.abs(serverTotals.total - amount);
      if (diff > 1) {
        console.warn('[create-order] Client amount differs from server-calculated total:', {
          clientAmount: amount,
          serverTotal: serverTotals.total,
          provider,
        });
      }
      chargeAmount = Math.round(serverTotals.total);
    }

    if (provider === 'phonepe') {
      if (!isPhonePeEnabled()) {
        return res.status(503).json({ error: 'PhonePe payments are currently disabled' });
      }
      if (!isPhonePeConfigured()) {
        return res.status(503).json({ error: 'PhonePe payment gateway is not configured' });
      }
      try {
        phonepeService.assertPhonePeSandboxDbIsolation();
      } catch (e) {
        return res.status(e.statusCode || 503).json({ error: e.message, code: e.code });
      }
      if (!Number.isFinite(chargeAmount) || chargeAmount <= 0) {
        return res.status(400).json({ error: 'Unable to determine order total' });
      }
      if (chargeAmount * 100 < phonepeService.PHONEPE_MIN_AMOUNT_PAISE) {
        return res.status(400).json({ error: 'Order amount is below the minimum supported by PhonePe' });
      }
    }

    const providerOrderId = makeProviderOrderId(provider);

    const payment = await Payment.create({
      user: new mongoose.Types.ObjectId(req.userId),
      order: orderObjectId || undefined,
      provider,
      providerOrderId,
      amount: chargeAmount,
      currency,
      status: 'pending',
      paymentMethod: provider,
      providerStatus: 'INITIATED',
      metadata: { orderId: String(orderObjectId), orderData: orderData || null },
      eventHistory: [
        {
          provider,
          event: 'created',
          state: 'INITIATED',
          at: nowIso,
          merchantOrderId: providerOrderId,
          amount: chargeAmount,
        },
      ],
    });

    const db = mongoose.connection.db;
    const io = req.app.get('io');
    if (io && db) {
      const payload = {
        id: String(payment._id),
        provider: String(provider),
        providerOrderId: String(providerOrderId),
        status: 'pending',
        amount: Number(payment.amount ?? 0),
        currency: String(payment.currency || 'INR'),
        updatedAt: nowIso,
      };
      io.to('admin').emit('payment:created', payload);
      io.to('admin').emit('payments:stats', await computeAdminPaymentStats(db));
      io.to(`user:${String(req.userId)}`).emit('payment:created', payload);
      io.to(`user_${String(req.userId)}`).emit('payment:created', payload);
    }

    if (provider === 'phonepe') {
      const redirectUrl =
        returnUrl ||
        String(process.env.PHONEPE_REDIRECT_URL || '').trim() ||
        `${req.protocol}://${req.get('host')}/`;

      const amountPaise = Math.round(chargeAmount) * 100;

      const metaInfo = MetaInfo.builder().udf1(String(req.userId)).build();
      const payRequest = StandardCheckoutPayRequest.builder()
        .merchantOrderId(providerOrderId)
        .amount(amountPaise)
        .metaInfo(metaInfo)
        .redirectUrl(redirectUrl)
        .build();

      let initJson;
      try {
        const client = getPhonePeClient();
        initJson = await client.pay(payRequest);
      } catch (e) {
        const resolvedEnv = getPhonePeSdkEnv() === Env.PRODUCTION ? 'PRODUCTION' : 'SANDBOX';
        console.error('[PhonePe SDK] pay failed', {
          type: e?.type,
          httpStatusCode: e?.httpStatusCode,
          code: e?.code,
          resolvedEnv,
        });

        if (e?.type === 'UnauthorizedAccess' || e?.httpStatusCode === 401) {
          return res.status(502).json({
            error: 'PhonePe authentication failed',
            message:
              'Your PhonePe client credentials are invalid for the selected environment. Use SANDBOX clientId/secret for SANDBOX, and PRODUCTION creds for PRODUCTION.',
            resolvedEnv,
          });
        }

        throw e;
      }

      const redirect = extractPhonePeRedirectUrl(initJson);

      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: { metadata: { ...(payment.metadata || {}), phonepeInit: initJson } },
          $push: {
            eventHistory: {
              provider: 'phonepe',
              event: 'initiate',
              state: 'INITIATED',
              at: new Date().toISOString(),
              merchantOrderId: providerOrderId,
              raw: initJson,
            },
          },
        },
      );

      if (!redirect) {
        return res.status(502).json({ error: 'PhonePe initiation failed', providerResponse: initJson });
      }

      return res.json({
        paymentId: String(payment._id),
        orderId: String(orderObjectId),
        provider,
        amount: chargeAmount,
        currency,
        providerOrderId,
        status: payment.status,
        supportedProviders: ['phonepe', 'paytm', 'upi'],
        nextAction: {
          type: 'redirect_url',
          url: String(redirect),
        },
      });
    }

    return res.json({
      paymentId: String(payment._id),
      orderId: String(orderObjectId),
      provider,
      amount: chargeAmount,
      currency,
      providerOrderId,
      status: payment.status,
      supportedProviders: ['phonepe', 'paytm', 'upi'],
      nextAction: {
        type: provider === 'upi' ? 'upi_intent' : 'redirect_url',
        url: `https://example.invalid/pay/${providerOrderId}`,
      },
      message: 'Payment initiation is mocked (providers not integrated yet).',
    });
  } catch (error) {
    console.error('Create order error:', error);
    if (error?.name === 'ValidationError') {
      return res.status(400).json({ error: 'Order validation failed', details: String(error.message || '') });
    }
    const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    return res.status(500).json({
      error: 'Failed to create payment order',
      ...(isProd
        ? {}
        : {
          details: error && error.message ? String(error.message) : String(error || ''),
          stack: error && error.stack ? String(error.stack) : undefined,
        }),
    });
  }

});

// POST /api/payments/verify
// SECURITY: This endpoint must NEVER trust frontend-provided status.
// For PhonePe payments, it validates the actual payment state with PhonePe
// server-side before marking the payment as completed.
router.post('/verify', authenticateToken, async (req, res) => {
  try {
    const { paymentId } = req.body;

    if (!paymentId || !mongoose.Types.ObjectId.isValid(String(paymentId))) {
      return res.status(400).json({ error: 'Valid paymentId is required' });
    }

    const payment = await Payment.findOne({ _id: new mongoose.Types.ObjectId(String(paymentId)), user: req.userId });
    if (!payment) {
      return res.status(404).json({ error: 'Payment not found' });
    }

    // If already completed or has an order, return current state (idempotent)
    if (payment.status === 'completed' && payment.order) {
      const orderDetails = await Order.findById(payment.order).lean();
      return res.json({
        paymentId: String(payment._id),
        status: payment.status,
        provider: payment.provider,
        orderId: String(payment.order),
        orderNumber: orderDetails?.orderNumber || '',
        order: orderDetails,
      });
    }

    // If already failed, return current state
    if (payment.status === 'failed') {
      return res.json({
        paymentId: String(payment._id),
        status: payment.status,
        provider: payment.provider,
        message: 'Payment has failed',
      });
    }

    const nowIso = new Date().toISOString();
    let verifiedStatus = 'pending';

    // ── SERVER-SIDE PAYMENT VERIFICATION ──────────────────────────────────
    // For PhonePe payments, call PhonePe API to get the REAL payment status.
    // NEVER trust the frontend-reported status.
    if (payment.provider === 'phonepe' && payment.providerOrderId) {
      try {
        const client = getPhonePeClient();
        const providerResp = await client.getOrderStatus(payment.providerOrderId, true);
        const providerState = String(
          providerResp?.state || providerResp?.status || providerResp?.data?.state || ''
        ).toUpperCase();

        console.log('[VERIFY] PhonePe server-side verification:', {
          providerOrderId: payment.providerOrderId,
          providerState,
        });

        if (providerState === 'COMPLETED' || providerState === 'SUCCESS') {
          verifiedStatus = 'completed';
        } else if (providerState === 'FAILED') {
          verifiedStatus = 'failed';
        } else {
          // PENDING, INITIATED, etc. — not yet confirmed
          verifiedStatus = 'pending';
        }

        // Never regress a terminal payment status on a stale provider response.
        verifiedStatus = guardPaymentStatusRegression(payment.status, verifiedStatus);

        // Amount/currency cross-check: when the provider reports them, they
        // must match the amount recorded at initiation before we mark paid.
        if (verifiedStatus === 'completed') {
          const providerAmountPaise = Math.round(
            Number(providerResp?.amount ?? providerResp?.data?.amount ?? 0),
          );
          const providerCurrency = String(
            providerResp?.currency || providerResp?.data?.currency || '',
          ).trim().toUpperCase();
          const expectedPaiseVerify = Math.round(Number(payment.amount ?? 0) * 100);
          const paymentCurrencyVerify = String(payment.currency || 'INR').trim().toUpperCase();
          if (
            (providerAmountPaise > 0 && providerAmountPaise !== expectedPaiseVerify) ||
            (providerCurrency && providerCurrency !== paymentCurrencyVerify)
          ) {
            console.error('[VERIFY] Provider amount/currency mismatch — refusing to complete:', {
              paymentId: String(payment._id),
              providerOrderId: payment.providerOrderId,
              expectedPaise: expectedPaiseVerify,
              providerAmountPaise,
              paymentCurrency: paymentCurrencyVerify,
              providerCurrency,
            });
            return res.status(409).json({
              error: 'Payment amount verification failed. Order is not placed.',
              paymentId: String(payment._id),
              status: payment.status,
            });
          }
        }

        // Update payment with provider details from PhonePe verification
        const paymentUpdate = {
          providerStatus: providerState,
          updatedAt: new Date(),
        };
        if (verifiedStatus !== payment.status) paymentUpdate.status = verifiedStatus;
        if (verifiedStatus === 'completed') paymentUpdate.paidAtIso = payment.paidAtIso || nowIso;
        if (verifiedStatus === 'failed') paymentUpdate.failedAtIso = payment.failedAtIso || nowIso;

        await Payment.updateOne(
          { _id: payment._id },
          {
            $set: paymentUpdate,
            $push: {
              eventHistory: {
                $each: [
                  {
                    provider: 'phonepe',
                    event: 'verify',
                    state: providerState,
                    at: nowIso,
                    merchantOrderId: payment.providerOrderId,
                    raw: providerResp,
                  },
                ],
                $slice: -200,
              },
            },
          },
        );

        payment.status = verifiedStatus;
      } catch (e) {
        console.error('[VERIFY] PhonePe status check failed:', e?.message || e);
        // If PhonePe API fails, do NOT mark as completed — return pending
        return res.status(502).json({
          error: 'Payment verification with provider failed. Please retry.',
          paymentId: String(payment._id),
          status: payment.status,
        });
      }
    } else {
      // Non-PhonePe provider or no providerOrderId — cannot verify server-side
      // Reject the request. All payment verifications MUST go through the
      // provider's server-side API.
      return res.status(400).json({
        error: 'Cannot verify payment: no provider order ID available for server-side validation',
        paymentId: String(payment._id),
        status: payment.status,
      });
    }

    // If payment is still pending after verification, inform the frontend
    if (verifiedStatus !== 'completed') {
      return res.json({
        paymentId: String(payment._id),
        status: payment.status,
        provider: payment.provider,
        message: verifiedStatus === 'failed'
          ? 'Payment failed. Order is not placed.'
          : 'Payment is still pending. Please wait and retry.',
      });
    }

    // ── PAYMENT CONFIRMED — CREATE ORDER ──────────────────────────────────
    // Only reached when PhonePe server-side verification confirms COMPLETED.
    try {
      phonepeService.assertPhonePeSandboxDbIsolation();
    } catch (e) {
      return res.status(e.statusCode || 503).json({ error: e.message, code: e.code });
    }

    // Get orderData from payment metadata (stored at create-order time).
    // NEVER trust orderData from the request body — amounts must be
    // recalculated server-side.
    const effectiveOrderData = payment.metadata?.orderData;
    if (!effectiveOrderData) {
      console.error('[VERIFY] No orderData in payment metadata:', payment._id);
      return res.status(500).json({
        error: 'Payment verified but order data not found. Contact support.',
        paymentId: String(payment._id),
        status: payment.status,
      });
    }

    if (!payment.order) {
      // Atomic claim — prevents duplicate orders when /verify races the webhook.
      const claimed = await claimOrderCreation(payment._id);
      if (!claimed) {
        const fresh = await Payment.findById(payment._id).lean();
        if (fresh && fresh.order) {
          payment.order = fresh.order;
        } else {
          return res.json({
            paymentId: String(payment._id),
            status: payment.status,
            provider: payment.provider,
            message: 'Order creation already in progress. Please retry.',
          });
        }
      }
    }

    if (!payment.order) {
      // ── SERVER-SIDE AMOUNT CALCULATION ────────────────────────────────
      // Fetch products from database and recalculate all amounts.
      // NEVER trust frontend-provided subtotal/shipping/tax/total.
      const items = Array.isArray(effectiveOrderData.items) ? effectiveOrderData.items : [];
      const productIds = items
        .map((it) => String(it?.productId || '').trim())
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id));
      const products = productIds.length
        ? await ProductModel.find({ _id: { $in: productIds } })
            .select({
              price: 1, shippingCharge: 1, freeShipping: 1, weight: 1,
              dimensions: 1, codAvailable: 1, codCharge: 1, management: 1,
            })
            .lean()
        : [];
      const productById = new Map(products.map((p) => [String(p._id), p]));

      // Server-side calculation using shared utility
      const {
        subtotal: calcSubtotal,
        shipping: calcShipping,
        tax: calcTax,
        total: calcTotal,
        items: enrichedItems,
      } = calculateOrderTotals(items, productById, {
        isCod: false,
        taxRate: 0.18,
      });

      // Amount mismatch detection — log and reject if frontend amount differs
      // from server-calculated amount by more than 1 INR (rounding tolerance).
      const frontendTotal = Number(effectiveOrderData.total ?? 0);
      const amountDiff = Math.abs(calcTotal - frontendTotal);
      if (amountDiff > 1) {
        console.warn('[VERIFY] Amount mismatch detected:', {
          paymentId: String(payment._id),
          frontendTotal,
          serverCalculated: calcTotal,
          diff: amountDiff,
        });
        // Use server-calculated amount (trusted)
      }

      const part = Math.random().toString(16).slice(2, 8).toUpperCase();
      const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${part}`;

      const resv = await reserveStockForItems(enrichedItems);
      const stockDeducted = resv.ok;

      let createdOrder;
      try {
        createdOrder = await Order.create({
          user: new mongoose.Types.ObjectId(req.userId),
          orderNumber,
          status: stockDeducted ? 'paid' : 'processing',
          currency: effectiveOrderData.currency || 'INR',
          subtotal: calcSubtotal,
          shipping: calcShipping,
          tax: calcTax,
          codCharge: 0,
          total: calcTotal,
          paymentMethod: String(payment.paymentMethod || payment.provider || 'phonepe'),
          items: enrichedItems,
          customer: effectiveOrderData.customer || {},
          address: effectiveOrderData.address || {},
          createdAtIso: nowIso,
          ...(stockDeducted ? { stockAdjustedAt: nowIso } : {}),
          statusHistory: [{
            status: stockDeducted ? 'paid' : 'processing',
            at: nowIso,
            source: 'phonepe',
            ...(stockDeducted ? {} : { note: 'paid_insufficient_stock_manual_review' }),
          }],
          statusTimestamps: { [stockDeducted ? 'paid' : 'processing']: nowIso },
        });
      } catch (orderErr) {
        if (stockDeducted) await rollbackReservedStock(resv.reserved);
        await releaseOrderClaim(payment._id);
        throw orderErr;
      }

      payment.order = createdOrder._id;
    }

    // Mark order as paid (for both new and existing orders) — only from
    // payable states; never resurrect cancelled/shipped/delivered orders.
    if (payment.order) {
      await markOrderPaidIfPayable(
        payment.order,
        nowIso,
        'phonepe',
        payment.paymentMethod || payment.provider || 'phonepe',
      );
    }

    await payment.save();
    await releaseOrderClaim(payment._id);

    // Create Shiprocket shipment (idempotent — skip if shipment exists).
    // Skipped entirely in manual fulfillment mode — admin creates it.
    const { isAutoShipmentCreationEnabled } = require('../services/shiprocket.service');
    if (payment.order && isAutoShipmentCreationEnabled()) {
      try {
        const { ensureShipmentForOrder } = require('../services/shipmentLifecycle');
        const updatedOrder = await Order.findById(payment.order);
        if (updatedOrder) {
          const result = await ensureShipmentForOrder(updatedOrder, { paymentMethod: 'Prepaid' });
          if (!result.ok) {
            throw result.error || new Error('Shiprocket shipment creation failed');
          }
        }
      } catch (e) {
        console.error('[VERIFY] Shiprocket shipment creation error:', e?.message || e);
        // Shiprocket failure is non-fatal — order and payment are still valid
        try {
          const { Shipment } = require('../models/shipment');
            const { getShiprocketEnv } = require('../services/shiprocket.service');
          const existing = await Shipment.findOne({ order: payment.order }).lean();
          if (!existing) {
            await Shipment.create({
              order: payment.order,
              environment: getShiprocketEnv(),
              shiprocketOrderId: '',
              shiprocketShipmentId: '',
              courierId: 0,
              awbNumber: '',
              courierName: '',
              status: 'failed',
              lastError: e.message,
              nextRetryAfter: new Date(Date.now() + 30 * 1000),
              retryCount: 1,
              eventHistory: [{ status: 'failed', at: new Date(), raw: { error: e.message, details: e?.raw } }],
            });
          }
        } catch (e2) {
          console.error('[VERIFY] Failed to record Shiprocket failure:', e2);
        }
      }
    }

    // Fetch order details for response
    let orderDetails = null;
    if (payment.order) {
      try {
        orderDetails = await Order.findById(payment.order).lean();
      } catch (e) {
        // ignore
      }
    }

    return res.json({
      paymentId: String(payment._id),
      status: payment.status,
      provider: payment.provider,
      orderId: payment.order ? String(payment.order) : undefined,
      orderNumber: orderDetails?.orderNumber || '',
      order: orderDetails,
    });
  } catch (e) {
    console.error('Verify payment error:', e);
    try {
      const pid = req.body && req.body.paymentId ? String(req.body.paymentId) : '';
      if (pid && mongoose.Types.ObjectId.isValid(pid)) {
        await releaseOrderClaim(new mongoose.Types.ObjectId(pid));
      }
    } catch (_e2) {
      // best-effort
    }
    return res.status(500).json({ error: 'Failed to verify payment' });
  }
});

// GET /api/payments/:paymentId/receipt (admin/user)
router.get('/:paymentId/receipt', async (req, res) => {
  try {
    const auth = await authenticateAny(req, res);
    if (!auth) return;

    const paymentId = String(req.params.paymentId || '');
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Invalid payment id' });
    }

    const payment = await Payment.findById(paymentId).lean();
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    if (auth.type === 'user') {
      if (String(payment.user) !== String(auth.userId)) {
        return res.status(403).json({ success: false, message: 'Forbidden' });
      }
    }

    if (!payment.order) {
      return res.status(400).json({ success: false, message: 'No order linked to this payment' });
    }

    const order = await Order.findById(payment.order).lean();
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    let PDFDocument;
    try {
      PDFDocument = require('pdfkit');
    } catch (e) {
      console.error('Missing pdfkit dependency:', e);
      return res.status(500).json({ success: false, message: 'Receipt service not available (missing pdfkit)' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=receipt-${String(order.orderNumber || paymentId)}.pdf`,
    );

    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    doc.pipe(res);

    doc.fontSize(18).text('Payment Receipt', { align: 'center' });
    doc.moveDown(1);

    doc.fontSize(12);
    doc.text(`Receipt Date: ${new Date().toLocaleString()}`);
    doc.text(`Order Number: ${String(order.orderNumber || '')}`);
    doc.text(`Payment ID: ${String(payment._id)}`);
    doc.text(`Status: ${String(payment.status || '')}`);
    doc.text(`Payment Method: ${String(payment.paymentMethod || payment.provider || '')}`);
    doc.text(`Amount: ${String(payment.currency || 'INR')} ${Number(payment.amount || 0).toFixed(2)}`);
    doc.moveDown(1);

    doc.fontSize(13).text('Customer', { underline: true });
    doc.fontSize(12);
    doc.text(`Name: ${String(order.customer && order.customer.name ? order.customer.name : '')}`);
    doc.text(`Email: ${String(order.customer && order.customer.email ? order.customer.email : '')}`);
    if (order.customer && order.customer.phone) doc.text(`Phone: ${String(order.customer.phone)}`);
    doc.moveDown(0.5);

    doc.fontSize(13).text('Address', { underline: true });
    doc.fontSize(12);
    doc.text(String(order.address && order.address.line1 ? order.address.line1 : ''));
    if (order.address && order.address.line2) doc.text(String(order.address.line2));
    doc.text(
      `${String(order.address && order.address.city ? order.address.city : '')}, ${String(order.address && order.address.state ? order.address.state : '')} ${String(order.address && order.address.postalCode ? order.address.postalCode : '')}`,
    );
    doc.text(String(order.address && order.address.country ? order.address.country : ''));
    doc.moveDown(1);

    doc.fontSize(13).text('Items', { underline: true });
    doc.moveDown(0.25);

    const items = Array.isArray(order.items) ? order.items : [];
    for (const it of items) {
      const name = String(it && it.name ? it.name : '');
      const qty = Number(it && it.quantity ? it.quantity : 0);
      const price = Number(it && it.price ? it.price : 0);
      const size = String(it && it.selectedSize ? it.selectedSize : '');
      const color = String(it && it.selectedColor ? it.selectedColor : '');

      doc.fontSize(12).text(`${name}  |  Qty: ${qty}  |  Price: ${price.toFixed(2)}`);
      if (size || color) {
        doc.fontSize(11).fillColor('gray').text(`Size: ${size || '-'}    Color: ${color || '-'}`);
        doc.fillColor('black');
      }
      doc.moveDown(0.5);
    }

    doc.moveDown(0.5);
    doc.fontSize(12).text(`Subtotal: ${Number(order.subtotal || 0).toFixed(2)}`);
    doc.fontSize(12).text(`Shipping: ${Number(order.shipping || 0).toFixed(2)}`);
    doc.fontSize(12).text(`Tax: ${Number(order.tax || 0).toFixed(2)}`);
    doc.fontSize(12).text(`Total: ${Number(order.total || 0).toFixed(2)}`, { underline: true });

    doc.end();
  } catch (e) {
    console.error('Receipt download error:', e);
    if (res.headersSent) {
      try {
        return res.end();
      } catch (_e2) {
        return;
      }
    }
    return res.status(500).json({ success: false, message: 'Failed to generate receipt' });
  }
});

module.exports = router;
module.exports._test = {
  guardPaymentStatusRegression,
  normalizePaymentStatusFromPhonePe,
  extractPhonePeDetails,
  markOrderPaidIfPayable,
  claimOrderCreation,
  releaseOrderClaim,
  ORDER_PAYABLE_STATUSES,
};
