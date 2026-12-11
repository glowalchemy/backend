/**
 * Direct UPI Payment Routes
 *
 * Customer endpoints (mounted at /api/payments/direct-upi):
 *  - POST /create-order
 *  - GET  /status/:paymentId
 *  - POST /submit-reference
 *  - POST /verify
 *
 * Webhook endpoint (mounted at /api/payments/webhook/direct-upi):
 *  - POST /
 *
 * Admin endpoints (mounted at /api/admin/payments/direct-upi):
 *  - POST /:paymentId/reconcile
 *  - POST /:paymentId/refund
 */

const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const { Payment } = require('../models/payment');
const { Order } = require('../models/order');
const { UserModel } = require('../models/user');
const { ProductModel } = require('../models/product');
const { authenticateAdmin, requireAdmin } = require('../middleware/adminAuth');
const { isValidTransition } = require('../middleware/stateMachine');
const { calculateOrderTotals } = require('../services/shippingCalculator');
const {
  validateOrderItems,
  reserveStockForItems,
  rollbackReservedStock,
} = require('../services/orderInventory');
const domainEvents = require('../services/domainEvents');
const directUpiService = require('../services/directUpi.service');

const JWT_SECRET = require('../config').jwtSecret;
const ORDER_CLAIM_STALE_MS = 10 * 60 * 1000;

async function authenticateCustomer(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) {
    return res.status(401).json({ success: false, message: 'Access token required' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type && decoded.type !== 'user') {
      return res.status(403).json({ success: false, message: 'Access denied: User token required' });
    }
    const uid = decoded.userId || decoded.id;
    if (!uid) {
      return res.status(401).json({ success: false, message: 'Invalid or expired token' });
    }
    const user = await UserModel.findById(uid).select('active email').lean();
    if (!user || !user.active) {
      return res.status(401).json({ success: false, message: 'Invalid or deactivated user account' });
    }
    req.userId = String(user._id);
    req.userEmail = String(user.email || '').toLowerCase();
    next();
  } catch (_e) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
}

async function claimOrderCreation(paymentId) {
  const staleBefore = new Date(Date.now() - ORDER_CLAIM_STALE_MS).toISOString();
  const claimed = await Payment.findOneAndUpdate(
    {
      _id: paymentId,
      $and: [
        { $or: [{ order: { $exists: false } }, { order: null }] },
        { $or: [{ orderClaimAt: { $exists: false } }, { orderClaimAt: null }, { orderClaimAt: { $lt: staleBefore } }] },
      ],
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

async function isUtrAlreadyUsed(utr, excludePaymentId) {
  if (!utr) return false;
  const q = {
    $or: [{ verifiedUTR: utr }, { transactionId: utr }, { paymentReference: utr }],
    ...(excludePaymentId ? { _id: { $ne: excludePaymentId } } : {}),
  };
  const hit = await Payment.findOne(q).select('_id').lean();
  return Boolean(hit);
}

async function confirmDirectUpiOrder(payment) {
  if (!payment) return null;
  if (payment.order) {
    return Order.findById(payment.order).lean();
  }

  const claimed = await claimOrderCreation(payment._id);
  if (!claimed) {
    const fresh = await Payment.findById(payment._id).lean();
    if (fresh?.order) return Order.findById(fresh.order).lean();
    return null;
  }

  // Crash recovery: if a prior attempt created the Order (using providerOrderId
  // as clientRequestId) but crashed before linking payment.order, reuse it.
  if (payment.providerOrderId) {
    const recoveredOrder = await mongoose.connection.db
      ?.collection('orders')
      .findOne({ clientRequestId: payment.providerOrderId });
    if (recoveredOrder) {
      await Payment.updateOne(
        { _id: payment._id },
        { $set: { order: recoveredOrder._id }, $unset: { orderClaimAt: '' } },
      );
      return recoveredOrder;
    }
  }

  const effectiveOrderData = payment.metadata?.orderData;
  if (!effectiveOrderData || !Array.isArray(effectiveOrderData.items)) {
    await releaseOrderClaim(payment._id);
    return null;
  }

  const items = effectiveOrderData.items;
  const pids = items
    .map((it) => String(it?.productId || '').trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id));
  const products = pids.length
    ? await ProductModel.find({ _id: { $in: pids } })
        .select({ price: 1, shippingCharge: 1, freeShipping: 1, weight: 1, dimensions: 1, management: 1, codAvailable: 1, codCharge: 1 })
        .lean()
    : [];
  const productById = new Map(products.map((p) => [String(p._id), p]));

  const totals = calculateOrderTotals(items, productById, { isCod: false, taxRate: 0.18 });
  const nowIso = new Date().toISOString();
  const resv = await reserveStockForItems(totals.items);
  const stockDeducted = resv.ok;

  const part = Math.random().toString(16).slice(2, 8).toUpperCase();
  const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${part}`;

  let createdOrder;
  try {
    createdOrder = await Order.create({
      user: payment.user,
      orderNumber,
      clientRequestId: payment.providerOrderId,
      status: stockDeducted ? 'paid' : 'processing',
      currency: payment.currency || 'INR',
      subtotal: totals.subtotal,
      shipping: totals.shipping,
      tax: totals.tax,
      codCharge: 0,
      total: totals.total,
      paymentMethod: 'direct_upi',
      items: totals.items,
      customer: effectiveOrderData.customer || {},
      address: effectiveOrderData.address || {},
      createdAtIso: nowIso,
      ...(stockDeducted ? { stockAdjustedAt: nowIso } : { requiresManualInventoryReview: true }),
      statusHistory: [
        {
          status: stockDeducted ? 'paid' : 'processing',
          at: nowIso,
          source: 'direct_upi',
          ...(stockDeducted ? {} : { note: 'paid_insufficient_stock_manual_review' }),
        },
      ],
      statusTimestamps: { [stockDeducted ? 'paid' : 'processing']: nowIso },
    });
  } catch (err) {
    if (stockDeducted) await rollbackReservedStock(resv.reserved);
    await releaseOrderClaim(payment._id);
    throw err;
  }

  await Payment.updateOne(
    { _id: payment._id },
    { $set: { order: createdOrder._id }, $unset: { orderClaimAt: '' } },
  );

  try {
    const user = await UserModel.findById(payment.user);
    if (user) {
      domainEvents.emit('order:placed', { user, order: createdOrder });
    }
  } catch (_e) {
    // non-fatal
  }

  return createdOrder.toObject ? createdOrder.toObject() : createdOrder;
}

// ============================================================================
// CUSTOMER ROUTER: /api/payments/direct-upi
// ============================================================================
const customerRouter = express.Router();

customerRouter.post('/create-order', authenticateCustomer, async (req, res) => {
  try {
    if (!directUpiService.isDirectUpiEnabled()) {
      return res.status(503).json({ success: false, message: 'Direct UPI payments are currently disabled' });
    }
    if (!directUpiService.isDirectUpiConfigured()) {
      return res.status(503).json({ success: false, message: 'Direct UPI payment gateway is not configured' });
    }
    try {
      directUpiService.assertDirectUpiSandboxDbIsolation();
    } catch (e) {
      return res.status(e.statusCode || 503).json({ success: false, message: e.message, code: e.code });
    }

    const orderData = req.body?.orderData;
    const currency = String(req.body?.currency || orderData?.currency || 'INR').trim().toUpperCase();
    if (currency !== 'INR') {
      return res.status(400).json({ success: false, message: 'Direct UPI only supports INR currency' });
    }
    if (!orderData || typeof orderData !== 'object' || !Array.isArray(orderData.items) || orderData.items.length === 0) {
      return res.status(400).json({ success: false, message: 'orderData.items is required' });
    }

    const validation = await validateOrderItems(orderData.items, { isCod: false });
    if (!validation.ok) {
      return res.status(validation.statusCode || 400).json({ success: false, message: validation.message });
    }

    const serverTotals = calculateOrderTotals(orderData.items, validation.productById, { isCod: false, taxRate: 0.18 });
    if (!Number.isFinite(serverTotals.total) || serverTotals.total <= 0) {
      return res.status(400).json({ success: false, message: 'Unable to determine order total' });
    }

    const amountRupees = serverTotals.total;
    const amountPaise = Math.round(amountRupees * 100);
    const idempotencyKey = String(req.body?.idempotencyKey || req.body?.clientRequestId || '').trim().slice(0, 100);
    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ items: serverTotals.items.map((i) => ({ id: i.productId, q: i.quantity })), total: amountPaise }))
      .digest('hex');

    if (idempotencyKey) {
      const existing = await Payment.findOne({
        user: new mongoose.Types.ObjectId(req.userId),
        provider: 'direct_upi',
        idempotencyKey,
      }).lean();

      if (existing) {
        if (existing.metadata?.payloadHash && existing.metadata.payloadHash !== payloadHash) {
          return res.status(409).json({ success: false, message: 'Idempotency key already used for a different order payload' });
        }
        const cfg = directUpiService.getDirectUpiConfig();
        const { upiUri, intentLinks } = directUpiService.buildNpciUpiUri({
          vpa: cfg.vpa,
          merchantName: cfg.merchantName,
          merchantOrderId: existing.providerOrderId,
          amountRupees: existing.amount,
          mcc: cfg.mcc,
        });
        return res.json({
          success: true,
          duplicate: true,
          paymentId: String(existing._id),
          merchantOrderId: existing.providerOrderId,
          providerOrderId: existing.providerOrderId,
          amount: existing.amount,
          amountPaise: existing.amountPaise,
          currency: existing.currency,
          status: existing.status,
          expiresAt: existing.expiresAt,
          autoVerify: directUpiService.isDirectUpiAutoVerifyEnabled(),
          merchantName: cfg.merchantName,
          upiUri,
          intentLinks,
        });
      }
    }

    const cfg = directUpiService.getDirectUpiConfig();
    const merchantOrderId = `DUPI_${Date.now()}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const expiryMinutes = directUpiService.getDirectUpiExpiryMinutes();
    const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);
    const nowIso = new Date().toISOString();

    const payment = await Payment.create({
      user: new mongoose.Types.ObjectId(req.userId),
      provider: 'direct_upi',
      paymentMethod: 'direct_upi',
      merchantOrderId,
      providerOrderId: merchantOrderId,
      amount: amountRupees,
      amountPaise,
      currency: 'INR',
      status: 'pending',
      providerStatus: 'INITIATED',
      verificationStatus: 'unverified',
      verificationSource: 'none',
      expiresAt,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      reconciliationStatus: 'pending',
      metadata: {
        payloadHash,
        env: cfg.env,
        providerAdapter: cfg.provider,
        merchantVpa: cfg.vpa,
        orderData: {
          ...orderData,
          subtotal: serverTotals.subtotal,
          shipping: serverTotals.shipping,
          tax: serverTotals.tax,
          codCharge: 0,
          total: serverTotals.total,
          items: serverTotals.items,
        },
      },
      eventHistory: [
        {
          provider: 'direct_upi',
          event: 'created',
          state: 'INITIATED',
          at: nowIso,
          merchantOrderId,
          amount: amountRupees,
        },
      ],
    });

    const { upiUri, intentLinks } = directUpiService.buildNpciUpiUri({
      vpa: cfg.vpa,
      merchantName: cfg.merchantName,
      merchantOrderId,
      amountRupees,
      mcc: cfg.mcc,
    });

    return res.status(201).json({
      success: true,
      paymentId: String(payment._id),
      merchantOrderId,
      providerOrderId: merchantOrderId,
      amount: amountRupees,
      amountPaise,
      currency: 'INR',
      status: payment.status,
      expiresAt: expiresAt.toISOString(),
      autoVerify: directUpiService.isDirectUpiAutoVerifyEnabled(),
      merchantName: cfg.merchantName,
      upiUri,
      intentLinks,
    });
  } catch (err) {
    console.error('[DirectUPI] create-order error:', err);
    return res.status(500).json({ success: false, message: 'Failed to initialize Direct UPI payment' });
  }
});

customerRouter.get('/status/:paymentId', authenticateCustomer, async (req, res) => {
  try {
    const paymentId = String(req.params.paymentId || '').trim();
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Invalid paymentId' });
    }

    let payment = await Payment.findOne({
      _id: new mongoose.Types.ObjectId(paymentId),
      user: new mongoose.Types.ObjectId(req.userId),
      provider: 'direct_upi',
    });

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    // Expire pending payment if past expiresAt
    if (payment.status === 'pending' && payment.expiresAt && new Date(payment.expiresAt).getTime() < Date.now()) {
      payment = await Payment.findOneAndUpdate(
        { _id: payment._id, status: 'pending' },
        {
          $set: {
            status: 'expired',
            verificationStatus: 'expired',
            providerStatus: 'EXPIRED',
          },
          $push: {
            eventHistory: {
              $each: [{ provider: 'direct_upi', event: 'expired', state: 'EXPIRED', at: new Date().toISOString() }],
              $slice: -200,
            },
          },
        },
        { new: true },
      );
    }

    // If auto-verify is enabled with an authorized provider, check provider status
    if (
      directUpiService.isDirectUpiEnabled() &&
      directUpiService.isDirectUpiAutoVerifyEnabled() &&
      ['pending', 'processing', 'under_review'].includes(payment.status)
    ) {
      try {
        const check = await directUpiService.verifyDirectUpiWithProvider(payment);
        if (check.ok && check.verified) {
          const cfg = directUpiService.getDirectUpiConfig();
          const amountOk = check.amountPaise === payment.amountPaise;
          const currencyOk = check.currency === payment.currency;
          const vpaOk = !check.merchantVpa || check.merchantVpa.toLowerCase() === cfg.vpa.toLowerCase();
          const utrDup = check.utr ? await isUtrAlreadyUsed(check.utr, payment._id) : false;

          if (amountOk && currencyOk && vpaOk && !utrDup) {
            const nowIso = new Date().toISOString();
            await Payment.updateOne(
              { _id: payment._id, status: { $in: ['pending', 'processing', 'under_review'] } },
              {
                $set: {
                  status: 'completed',
                  providerStatus: check.state || 'COMPLETED',
                  verificationStatus: 'verified',
                  verificationSource: 'authorized_provider_api',
                  verifiedAt: new Date(nowIso),
                  paidAtIso: payment.paidAtIso || nowIso,
                  verifiedUTR: check.utr || undefined,
                  transactionId: check.utr || payment.transactionId,
                  reconciliationStatus: 'reconciled',
                },
                $push: {
                  eventHistory: {
                    $each: [{ provider: 'direct_upi', event: 'provider_status_verified', state: check.state, at: nowIso, transactionId: check.utr }],
                    $slice: -200,
                  },
                },
              },
            );
            payment = await Payment.findById(payment._id);
            await confirmDirectUpiOrder(payment);
          }
        }
      } catch (e) {
        console.warn('[DirectUPI] Provider status check failed:', e?.message || e);
      }
    }

    const orderDoc = payment.order ? await Order.findById(payment.order).select('orderNumber status total').lean() : null;
    return res.json({
      success: true,
      data: {
        paymentId: String(payment._id),
        merchantOrderId: payment.providerOrderId,
        amount: payment.amount,
        currency: payment.currency,
        status: payment.status,
        verificationStatus: payment.verificationStatus,
        verificationSource: payment.verificationSource,
        expiresAt: payment.expiresAt,
        autoVerify: directUpiService.isDirectUpiAutoVerifyEnabled(),
        orderId: payment.order ? String(payment.order) : null,
        orderNumber: orderDoc?.orderNumber || null,
        order: orderDoc,
      },
    });
  } catch (err) {
    console.error('[DirectUPI] status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch payment status' });
  }
});

customerRouter.post('/submit-reference', authenticateCustomer, async (req, res) => {
  try {
    if (!directUpiService.isDirectUpiEnabled()) {
      return res.status(503).json({ success: false, message: 'Direct UPI payments are currently disabled' });
    }
    const paymentId = String(req.body?.paymentId || '').trim();
    const utr = String(req.body?.utr || '').trim();
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Valid paymentId is required' });
    }
    if (!directUpiService.isValidUtr(utr)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid 12-digit numeric UTR reference' });
    }

    const payment = await Payment.findOne({
      _id: new mongoose.Types.ObjectId(paymentId),
      user: new mongoose.Types.ObjectId(req.userId),
      provider: 'direct_upi',
    });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }
    if (['completed', 'refunded', 'partially_refunded'].includes(payment.status)) {
      return res.json({ success: true, status: payment.status, message: 'Payment already confirmed' });
    }
    if (payment.status === 'expired' || (payment.expiresAt && new Date(payment.expiresAt).getTime() < Date.now())) {
      return res.status(400).json({ success: false, message: 'Payment session has expired. Please start a new payment.' });
    }

    if (await isUtrAlreadyUsed(utr, payment._id)) {
      return res.status(409).json({ success: false, message: 'This UTR reference has already been submitted for another payment' });
    }

    // NEVER mark as completed on customer UTR submission — only move to under_review.
    const nowIso = new Date().toISOString();
    await Payment.updateOne(
      { _id: payment._id, status: { $in: ['pending', 'processing', 'under_review'] } },
      {
        $set: {
          status: 'under_review',
          verificationStatus: 'manual_review_required',
          paymentReference: utr,
          providerStatus: 'UTR_SUBMITTED',
          reconciliationStatus: 'pending',
        },
        $push: {
          eventHistory: {
            $each: [{ provider: 'direct_upi', event: 'customer_utr_submitted', state: 'UNDER_REVIEW', at: nowIso, transactionId: utr }],
            $slice: -200,
          },
        },
      },
    );

    return res.status(202).json({
      success: true,
      status: 'under_review',
      verificationStatus: 'manual_review_required',
      message: 'Reference submitted for verification. Your order will be confirmed once payment is verified against our bank statement.',
    });
  } catch (err) {
    console.error('[DirectUPI] submit-reference error:', err);
    return res.status(500).json({ success: false, message: 'Failed to submit payment reference' });
  }
});

customerRouter.post('/verify', authenticateCustomer, async (req, res) => {
  try {
    if (!directUpiService.isDirectUpiEnabled()) {
      return res.status(503).json({ success: false, message: 'Direct UPI payments are currently disabled' });
    }
    const paymentId = String(req.body?.paymentId || '').trim();
    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Valid paymentId is required' });
    }

    const payment = await Payment.findOne({
      _id: new mongoose.Types.ObjectId(paymentId),
      user: new mongoose.Types.ObjectId(req.userId),
      provider: 'direct_upi',
    });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    if (payment.status === 'completed' && payment.order) {
      const order = await Order.findById(payment.order).lean();
      return res.json({
        success: true,
        status: 'completed',
        orderId: String(payment.order),
        orderNumber: order?.orderNumber || '',
        order,
      });
    }

    if (!directUpiService.isDirectUpiAutoVerifyEnabled()) {
      return res.status(202).json({
        success: false,
        manualReviewRequired: true,
        status: payment.status,
        verificationStatus: payment.verificationStatus,
        message: 'Automatic verification is disabled. Payment awaits authorized bank/admin reconciliation.',
      });
    }

    const check = await directUpiService.verifyDirectUpiWithProvider(payment);
    if (!check.ok || !check.verified) {
      return res.status(202).json({
        success: false,
        status: payment.status,
        message: check.reason || 'Payment is not yet confirmed by the provider.',
      });
    }

    const cfg = directUpiService.getDirectUpiConfig();
    if (check.amountPaise !== payment.amountPaise || check.currency !== payment.currency) {
      return res.status(409).json({ success: false, message: 'Payment amount or currency mismatch' });
    }
    if (check.merchantVpa && check.merchantVpa.toLowerCase() !== cfg.vpa.toLowerCase()) {
      return res.status(409).json({ success: false, message: 'Merchant account mismatch' });
    }
    if (check.utr && (await isUtrAlreadyUsed(check.utr, payment._id))) {
      return res.status(409).json({ success: false, message: 'Duplicate UTR transaction reference' });
    }

    const nowIso = new Date().toISOString();
    await Payment.updateOne(
      { _id: payment._id, status: { $in: ['pending', 'processing', 'under_review'] } },
      {
        $set: {
          status: 'completed',
          providerStatus: check.state || 'COMPLETED',
          verificationStatus: 'verified',
          verificationSource: 'authorized_provider_api',
          verifiedAt: new Date(nowIso),
          paidAtIso: payment.paidAtIso || nowIso,
          verifiedUTR: check.utr || undefined,
          transactionId: check.utr || payment.transactionId,
          reconciliationStatus: 'reconciled',
        },
        $push: {
          eventHistory: {
            $each: [{ provider: 'direct_upi', event: 'verify', state: check.state, at: nowIso, transactionId: check.utr }],
            $slice: -200,
          },
        },
      },
    );

    const freshPayment = await Payment.findById(payment._id);
    const order = await confirmDirectUpiOrder(freshPayment);
    return res.json({
      success: true,
      status: 'completed',
      orderId: order ? String(order._id) : null,
      orderNumber: order?.orderNumber || '',
      order,
    });
  } catch (err) {
    console.error('[DirectUPI] verify error:', err);
    return res.status(500).json({ success: false, message: 'Failed to verify Direct UPI payment' });
  }
});

// ============================================================================
// WEBHOOK ROUTER: /api/payments/webhook/direct-upi
// ============================================================================
const webhookRouter = express.Router();

webhookRouter.post('/', async (req, res) => {
  try {
    if (!directUpiService.isDirectUpiEnabled()) {
      return res.status(503).json({ ok: false, message: 'Direct UPI is currently disabled' });
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
    const sig = req.headers['x-direct-upi-signature'] || req.headers['x-webhook-signature'] || '';
    const sigCheck = directUpiService.verifyDirectUpiWebhookSignature(rawBody, sig);
    if (!sigCheck.ok) {
      return res.status(401).json({ ok: false, message: sigCheck.reason });
    }

    let body;
    try {
      body = Buffer.isBuffer(req.body) ? JSON.parse(rawBody.toString('utf8')) : (req.body || {});
    } catch (_e) {
      return res.status(400).json({ ok: false, message: 'Invalid JSON payload' });
    }

    const merchantOrderId = String(body.merchantOrderId || body.orderId || body.tr || '').trim();
    const eventId = String(body.eventId || body.id || `${merchantOrderId}_${body.utr || body.transactionId || ''}`).trim();
    const state = String(body.status || body.state || '').trim().toUpperCase();
    const utr = String(body.utr || body.bankReference || body.transactionId || '').trim();
    const amountPaise = Number(body.amountPaise ?? (Number(body.amount || 0) * 100)) || 0;
    const currency = String(body.currency || 'INR').trim().toUpperCase();
    const merchantVpa = String(body.merchantVpa || body.vpa || '').trim();

    if (!merchantOrderId) {
      return res.status(400).json({ ok: false, message: 'Missing merchantOrderId' });
    }

    const payment = await Payment.findOne({ provider: 'direct_upi', providerOrderId: merchantOrderId });
    if (!payment) {
      return res.status(200).json({ ok: true, message: 'Unknown merchantOrderId ignored' });
    }

    // Event deduplication
    const alreadySeen = Array.isArray(payment.eventHistory) && payment.eventHistory.some((e) => e.orderId === eventId && eventId);
    if (alreadySeen) {
      return res.json({ ok: true, duplicate: true });
    }

    const cfg = directUpiService.getDirectUpiConfig();
    const isSuccess = state === 'COMPLETED' || state === 'SUCCESS' || state === 'PAID';
    const isFailed = state === 'FAILED';
    const nowIso = new Date().toISOString();

    if (isSuccess) {
      const expectedPaise = Math.round(Number(payment.amount ?? 0) * 100);
    if (!Number.isInteger(amountPaise) || amountPaise !== expectedPaise || amountPaise !== payment.amountPaise || currency !== payment.currency) {
        await Payment.updateOne(
          { _id: payment._id },
          {
            $set: { reconciliationStatus: 'mismatch' },
            $push: {
              eventHistory: {
                $each: [{ provider: 'direct_upi', event: 'webhook_mismatch', state, at: nowIso, orderId: eventId, amount: amountPaise, amountMismatch: amountPaise !== payment.amountPaise, currencyMismatch: currency !== payment.currency }],
                $slice: -200,
              },
            },
          },
        );
        return res.status(409).json({ ok: false, message: 'Amount or currency mismatch' });
      }
      if (merchantVpa && cfg.vpa && merchantVpa.toLowerCase() !== cfg.vpa.toLowerCase()) {
        return res.status(409).json({ ok: false, message: 'Merchant VPA mismatch' });
      }
      if (utr && (await isUtrAlreadyUsed(utr, payment._id))) {
        return res.status(409).json({ ok: false, message: 'Duplicate UTR transaction reference' });
      }

      // Guard against regressing terminal status
      if (payment.status === 'refunded' || payment.status === 'partially_refunded') {
        return res.json({ ok: true, status: payment.status });
      }

      const wasExpiredOrCancelled = payment.status === 'expired' || payment.status === 'cancelled';
      if (isValidTransition('payment', payment.status, 'completed') || payment.status === 'completed') {
        await Payment.updateOne(
          { _id: payment._id },
          {
            $set: {
              status: 'completed',
              providerStatus: state,
              verificationStatus: 'verified',
              verificationSource: 'authorized_webhook',
              verifiedAt: payment.verifiedAt || new Date(nowIso),
              paidAtIso: payment.paidAtIso || nowIso,
              verifiedUTR: utr || payment.verifiedUTR,
              transactionId: utr || payment.transactionId,
              reconciliationStatus: wasExpiredOrCancelled ? 'late_payment' : 'reconciled',
            },
            $push: {
              eventHistory: {
                $each: [{ provider: 'direct_upi', event: 'webhook', state, at: nowIso, orderId: eventId, transactionId: utr, amount: amountPaise }],
                $slice: -200,
              },
            },
          },
        );

        const fresh = await Payment.findById(payment._id);
        await confirmDirectUpiOrder(fresh);
      }
      return res.json({ ok: true, status: 'completed' });
    }

    if (isFailed) {
      // Never overwrite completed/refunded with failed
      if (['completed', 'refunded', 'partially_refunded'].includes(payment.status)) {
        return res.json({ ok: true, status: payment.status });
      }
      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: {
            status: 'failed',
            providerStatus: state,
            verificationStatus: 'rejected',
            failedAtIso: payment.failedAtIso || nowIso,
          },
          $push: {
            eventHistory: {
              $each: [{ provider: 'direct_upi', event: 'webhook', state, at: nowIso, orderId: eventId }],
              $slice: -200,
            },
          },
        },
      );
      return res.json({ ok: true, status: 'failed' });
    }

    return res.json({ ok: true, status: payment.status });
  } catch (err) {
    console.error('[DirectUPI] webhook error:', err);
    return res.status(500).json({ ok: false, message: 'Webhook processing error' });
  }
});

// ============================================================================
// ADMIN ROUTER: /api/admin/payments/direct-upi
// ============================================================================
const adminRouter = express.Router();

adminRouter.post('/:paymentId/reconcile', authenticateAdmin, requireAdmin, async (req, res) => {
  try {
    const paymentId = String(req.params.paymentId || '').trim();
    const action = String(req.body?.action || '').trim().toLowerCase();
    const utr = String(req.body?.utr || '').trim();
    const bankEvidence = String(req.body?.bankEvidence || '').trim();
    const reason = String(req.body?.reason || '').trim();

    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Invalid paymentId' });
    }
    if (!['confirm', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, message: 'action must be confirm or reject' });
    }
    if (reason.length < 5) {
      return res.status(400).json({ success: false, message: 'Audit reason (min 5 chars) is required' });
    }

    const payment = await Payment.findOne({ _id: new mongoose.Types.ObjectId(paymentId), provider: 'direct_upi' });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Direct UPI payment not found' });
    }

    const nowIso = new Date().toISOString();
    const adminId = String(req.admin._id);

    if (action === 'confirm') {
      const confirmedAmount = Number(req.body?.confirmedAmount);
      const recipientVpa = String(req.body?.recipientVpa || '').trim().toLowerCase();
      const expectedVpa = String(payment.metadata?.merchantVpa || '').trim().toLowerCase();

      if (!Number.isFinite(confirmedAmount) || Math.abs(confirmedAmount - Number(payment.amount)) > 0.01) {
        return res.status(400).json({
          success: false,
          message: `Confirmed amount must match expected payment amount (₹${Number(payment.amount).toFixed(2)})`,
        });
      }
      if (expectedVpa && recipientVpa !== expectedVpa) {
        return res.status(400).json({
          success: false,
          message: 'Recipient UPI VPA does not match expected merchant account',
        });
      }
      if (!directUpiService.isValidUtr(utr)) {
        return res.status(400).json({ success: false, message: 'Valid 12-digit UTR is required to confirm payment' });
      }
      if (bankEvidence.length < 5) {
        return res.status(400).json({ success: false, message: 'Bank statement/alert evidence is required to confirm payment' });
      }
      if (await isUtrAlreadyUsed(utr, payment._id)) {
        return res.status(409).json({ success: false, message: 'This UTR is already assigned to another payment' });
      }
      if (['refunded', 'partially_refunded'].includes(payment.status)) {
        return res.status(400).json({ success: false, message: `Cannot confirm payment in status ${payment.status}` });
      }

      const wasExpiredOrCancelled = ['expired', 'cancelled'].includes(payment.status);
      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: {
            status: 'completed',
            providerStatus: 'ADMIN_RECONCILED',
            verificationStatus: 'verified',
            verificationSource: 'admin_manual_bank_reconciliation',
            verifiedAt: payment.verifiedAt || new Date(nowIso),
            paidAtIso: payment.paidAtIso || nowIso,
            verifiedUTR: utr,
            transactionId: utr,
            reconciliationStatus: wasExpiredOrCancelled ? 'late_payment' : 'reconciled',
          },
          $push: {
            eventHistory: {
              $each: [
                {
                  provider: 'direct_upi',
                  event: 'admin_reconcile_confirm',
                  state: 'COMPLETED',
                  at: nowIso,
                  transactionId: utr,
                  raw: { adminId, bankEvidence, reason },
                },
              ],
              $slice: -200,
            },
          },
        },
      );

      const fresh = await Payment.findById(payment._id);
      const order = await confirmDirectUpiOrder(fresh);
      return res.json({
        success: true,
        message: 'Payment reconciled and order confirmed',
        data: {
          paymentId: String(payment._id),
          status: 'completed',
          verifiedUTR: utr,
          orderId: order ? String(order._id) : null,
          orderNumber: order?.orderNumber || null,
        },
      });
    }

    // Reject
    if (['completed', 'refunded', 'partially_refunded'].includes(payment.status)) {
      return res.status(400).json({ success: false, message: `Cannot reject payment in status ${payment.status}` });
    }
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: 'failed',
          providerStatus: 'ADMIN_REJECTED',
          verificationStatus: 'rejected',
          failedAtIso: payment.failedAtIso || nowIso,
          reconciliationStatus: 'reconciled',
        },
        $push: {
          eventHistory: {
            $each: [
              {
                provider: 'direct_upi',
                event: 'admin_reconcile_reject',
                state: 'FAILED',
                at: nowIso,
                raw: { adminId, bankEvidence, reason },
              },
            ],
            $slice: -200,
          },
        },
      },
    );

    return res.json({
      success: true,
      message: 'Payment marked as failed',
      data: { paymentId: String(payment._id), status: 'failed' },
    });
  } catch (err) {
    console.error('[DirectUPI] admin reconcile error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reconcile payment' });
  }
});

adminRouter.post('/:paymentId/refund', authenticateAdmin, requireAdmin, async (req, res) => {
  try {
    const paymentId = String(req.params.paymentId || '').trim();
    const amount = Number(req.body?.amount ?? 0);
    const refundReference = String(req.body?.refundReference || '').trim();
    const reason = String(req.body?.reason || '').trim();

    if (!mongoose.Types.ObjectId.isValid(paymentId)) {
      return res.status(400).json({ success: false, message: 'Invalid paymentId' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid positive refund amount is required' });
    }
    if (refundReference.length < 4 || reason.length < 5) {
      return res.status(400).json({ success: false, message: 'Manual bank refundReference and audit reason are required' });
    }

    const staleBefore = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const payment = await Payment.findOneAndUpdate(
      {
        _id: new mongoose.Types.ObjectId(paymentId),
        provider: 'direct_upi',
        status: { $in: ['completed', 'partially_refunded'] },
        $or: [
          { 'metadata.refundClaimAt': { $exists: false } },
          { 'metadata.refundClaimAt': null },
          { 'metadata.refundClaimAt': { $lt: staleBefore } },
        ],
      },
      { $set: { 'metadata.refundClaimAt': new Date().toISOString() } },
      { new: true },
    );

    if (!payment) {
      return res.status(409).json({ success: false, message: 'Payment not eligible for refund or refund already in progress' });
    }

    try {
      const alreadyRefunded = Number(payment.metadata?.refundedAmount ?? 0) || 0;
      const remaining = Math.round((Number(payment.amount) - alreadyRefunded) * 100) / 100;
      if (amount > remaining) {
        await Payment.updateOne({ _id: payment._id }, { $unset: { 'metadata.refundClaimAt': '' } });
        return res.status(400).json({ success: false, message: `Refund amount exceeds remaining balance (₹${remaining})` });
      }

      const nextRefunded = Math.round((alreadyRefunded + amount) * 100) / 100;
      const fullyRefunded = nextRefunded >= Number(payment.amount);
      const nextStatus = fullyRefunded ? 'refunded' : 'partially_refunded';
      const nowIso = new Date().toISOString();

      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: {
            status: nextStatus,
            refundStatus: nextStatus,
            refundedAtIso: fullyRefunded ? nowIso : payment.refundedAtIso,
            'metadata.refundedAmount': nextRefunded,
          },
          $unset: { 'metadata.refundClaimAt': '' },
          $push: {
            eventHistory: {
              $each: [
                {
                  provider: 'direct_upi',
                  event: 'admin_manual_refund',
                  state: nextStatus.toUpperCase(),
                  at: nowIso,
                  refundId: refundReference,
                  refundAmount: amount,
                  raw: { adminId: String(req.admin._id), reason, mode: 'manual_bank_transfer' },
                },
              ],
              $slice: -200,
            },
          },
        },
      );

      return res.json({
        success: true,
        message: 'Manual Direct UPI refund recorded',
        data: {
          paymentId: String(payment._id),
          status: nextStatus,
          refundedAmount: nextRefunded,
          refundReference,
        },
      });
    } catch (innerErr) {
      await Payment.updateOne({ _id: payment._id }, { $unset: { 'metadata.refundClaimAt': '' } });
      throw innerErr;
    }
  } catch (err) {
    console.error('[DirectUPI] admin refund error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record refund' });
  }
});

module.exports = {
  customerRouter,
  webhookRouter,
  adminRouter,
  confirmDirectUpiOrder,
};
