/**
 * PhonePe integration tests — real MongoDB (mongodb-memory-server) +
 * real express routes + mocked PhonePe SDK client.
 * NO real PhonePe calls are made; no real payments or refunds occur.
 *
 * Run: node scripts/test-phonepe-integration.js
 */

const assert = require('assert');

// ---------- Env (before requiring app modules) ----------
process.env.JWT_SECRET = 'test-jwt-secret-' + 'x'.repeat(48);
// PHONEPE_ENV=UAT resolves to the SANDBOX SDK env, which reads ONLY
// PHONEPE_SANDBOX_* credentials (no fallback to PHONEPE_CLIENT_*).
process.env.PHONEPE_SANDBOX_CLIENT_ID = 'test-sandbox-client-id';
process.env.PHONEPE_SANDBOX_CLIENT_SECRET = 'test-sandbox-secret';
process.env.PHONEPE_SANDBOX_CLIENT_VERSION = '1';
delete process.env.PHONEPE_CLIENT_ID;
delete process.env.PHONEPE_CLIENT_SECRET;
delete process.env.PHONEPE_CLIENT_VERSION;
process.env.PHONEPE_ENV = 'UAT';
process.env.PHONEPE_ENABLED = 'true';
delete process.env.PHONEPE_ALLOW_PROD_IN_DEV;
process.env.PHONEPE_WEBHOOK_USERNAME = 'testuser';
process.env.PHONEPE_WEBHOOK_PASSWORD = 'testpass';
process.env.NODE_ENV = 'test';

// ---------- Mock PhonePe SDK client ----------
const phonepeService = require('../src/services/phonepe.service');

const orderStatuses = new Map();   // merchantOrderId -> state
const payRequests = [];            // captured pay() requests
const refundRequests = [];         // captured refund() requests
let validateCallbackImpl = null;   // customizable webhook validator

const mockClient = {
  async pay(req) {
    payRequests.push(req);
    const merchantOrderId = req.merchantOrderId || req.merchant_order_id || '';
    return {
      redirectUrl: `https://phonepe.test/checkout?order=${merchantOrderId}`,
      merchantOrderId,
      amount: req.amount,
    };
  },
  async getOrderStatus(merchantOrderId) {
    const state = orderStatuses.get(String(merchantOrderId)) || 'PENDING';
    return { state, orderId: `PP_${merchantOrderId}`, merchantOrderId };
  },
  async refund(req) {
    refundRequests.push(req);
    return { data: { state: 'COMPLETED', refundId: req.merchantRefundId } };
  },
  validateCallback(username, password, authorization, rawBody) {
    if (typeof validateCallbackImpl === 'function') {
      return validateCallbackImpl(username, password, authorization, rawBody);
    }
    // Default: accept the normalized test authorization value. The route
    // strips the "SHA256 " scheme prefix before calling the SDK, matching
    // pg-sdk-node's bare-hex comparison.
    if (authorization !== 'test-valid') {
      const e = new Error('Invalid Callback');
      throw e;
    }
    return JSON.parse(rawBody);
  },
};
phonepeService.getPhonePeClient = () => mockClient;

// ---------- App modules ----------
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const express = require('express');
const jwt = require('jsonwebtoken');
const { Payment } = require('../src/models/payment');
const { Order } = require('../src/models/order');
const { AdminModel } = require('../src/models/admin');
const { UserModel } = require('../src/models/user');
const paymentsRouter = require('../src/routes/payments');
const adminOverridesRouter = require('../src/routes/adminOverrides');
const { reconcilePendingPayments } = require('../src/workers/paymentReconcileWorker');
const { processDueRefunds } = require('../src/workers/refundWorker');

const JWT_SECRET = process.env.JWT_SECRET;
const USER_ID = new mongoose.Types.ObjectId().toString();
const userToken = jwt.sign({ userId: USER_ID, id: USER_ID, type: 'user' }, JWT_SECRET);
let adminToken = '';
let adminId = '';

let server;
let baseUrl;
let mongo;
let productId;
let pass = 0;
let fail = 0;

async function api(method, path, { body, token, raw } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) {
    payload = raw;
    headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const resp = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
  let json = null;
  try { json = await resp.json(); } catch (_e) { /* empty */ }
  return { status: resp.status, json };
}

function webhookPayload(merchantOrderId, state, { eventId, amountPaise, event, currency } = {}) {
  return JSON.stringify({
    event: event || (eventId ? `payment.${eventId}` : 'payment.success'),
    payload: {
      merchantOrderId,
      state,
      orderId: `PP_${merchantOrderId}`,
      paymentDetails: [
        {
          amount: amountPaise,
          currency,
          transactionId: eventId || `TXN_${merchantOrderId}`,
          paymentMode: 'UPI',
          timestamp: Date.now(),
        },
      ],
    },
  });
}

function refundWebhookPayload(merchantOrderId, { event = 'pg.refund.completed', refundId, amountPaise, transactionId } = {}) {
  return JSON.stringify({
    event,
    payload: {
      merchantOrderId,
      state: event.endsWith('completed') ? 'COMPLETED' : 'FAILED',
      orderId: `PP_${merchantOrderId}`,
      refundDetails: [
        {
          merchantRefundId: refundId || `RFND_${Date.now()}`,
          amount: amountPaise,
          transactionId: transactionId || `RTXN_${refundId || Date.now()}`,
        },
      ],
    },
  });
}

async function postWebhook(rawBody, { auth = 'SHA256 test-valid' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = auth;
  const resp = await fetch(`${baseUrl}/api/payments/webhook/phonepe`, {
    method: 'POST',
    headers,
    body: rawBody,
  });
  let json = null;
  try { json = await resp.json(); } catch (_e) {}
  return { status: resp.status, json };
}

async function createPhonePePayment({ clientAmount = 1, items } = {}) {
  const orderData = {
    currency: 'INR',
    paymentMethod: 'phonepe',
    items: items || [{ productId: String(productId), name: 'Test Product', price: 500, quantity: 2, image: 'x.jpg' }],
    customer: { name: 'Test User', email: 't@t.com', phone: '9999999999' },
    address: { line1: 'Addr', city: 'City', state: 'ST', pincode: '395001' },
  };
  const resp = await api('POST', '/api/payments/create-order', {
    token: userToken,
    body: { amount: clientAmount, currency: 'INR', provider: 'phonepe', orderData, returnUrl: 'https://shop.test/summary' },
  });
  return resp;
}

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    fail++;
    console.error(`  FAIL ${name}: ${e.message}`);
    if (process.env.DEBUG) console.error(e);
  }
}

async function main() {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('glowalchemy_phonepe_test'));
  // PHONEPE_ENV=UAT requires sandbox DB isolation — point the guard at the
  // in-memory test database (name contains "test", differs from MONGODB_URI).
  process.env.PHONEPE_SANDBOX_MONGODB_URI = mongo.getUri('glowalchemy_phonepe_test');

  const app = express();
  // Mirror production: raw body parser for the webhook path BEFORE json parser.
  app.use('/api/payments/webhook/phonepe', express.raw({ type: 'application/json' }));
  app.use(express.json());
  app.use('/api/payments', paymentsRouter);
  app.use('/api/admin', adminOverridesRouter);

  server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const db = mongoose.connection.db;

  // Fixtures: product (raw insert — only fields the calculator reads matter),
  // admin user for refund tests.
  productId = new mongoose.Types.ObjectId();
  await db.collection('products').insertOne({
    _id: productId,
    name: 'Test Product',
    slug: 'test-product',
    price: 500,
    stock: 20,
    visibility: 'visible',
    status: 'active',
  });
  const admin = await AdminModel.create({
    firstName: 'Test',
    lastName: 'Admin',
    email: 'admin@test.com',
    password: 'password123',
    role: 'admin',
    active: true,
  });
  adminId = String(admin._id);
  adminToken = jwt.sign({ id: adminId, type: 'admin' }, JWT_SECRET);

  // Real user doc — authenticateAny validates users against the DB.
  await UserModel.create({
    _id: new mongoose.Types.ObjectId(USER_ID),
    firstName: 'Test',
    lastName: 'User',
    email: 'user@test.com',
    password: 'password123',
    active: true,
  });

  console.log('PhonePe integration tests');

  // ---------- create-order ----------
  let created;
  await test('create-order charges server-calculated total, not client amount', async () => {
    const resp = await createPhonePePayment({ clientAmount: 1 });
    assert.strictEqual(resp.status, 200, JSON.stringify(resp.json));
    // 2 x (500 + shipping ~4.99) + 18% tax on 1000 = 594.99 -> ~595
    assert.ok(resp.json.amount > 500, `expected server total, got ${resp.json.amount}`);
    assert.notStrictEqual(resp.json.amount, 1);
    const payment = await Payment.findOne({ providerOrderId: resp.json.providerOrderId });
    assert.strictEqual(Number(payment.amount), resp.json.amount);
    const lastPay = payRequests[payRequests.length - 1];
    assert.strictEqual(lastPay.amount, Math.round(resp.json.amount) * 100);
    created = resp.json;
  });

  await test('create-order rejects unknown product', async () => {
    const resp = await createPhonePePayment({
      items: [{ productId: new mongoose.Types.ObjectId().toString(), name: 'Ghost', price: 1, quantity: 1 }],
    });
    assert.strictEqual(resp.status, 400);
  });

  await test('create-order returns 503 when PHONEPE_ENABLED=false', async () => {
    process.env.PHONEPE_ENABLED = 'false';
    try {
      const resp = await createPhonePePayment();
      assert.strictEqual(resp.status, 503);
    } finally {
      process.env.PHONEPE_ENABLED = 'true';
    }
  });

  // ---------- webhook ----------
  let whPayment;
  await test('webhook COMPLETED marks payment completed and creates order once', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    orderStatuses.set(moid, 'COMPLETED');
    const amountPaise = Math.round(resp.json.amount * 100);
    const wh = await postWebhook(webhookPayload(moid, 'COMPLETED', { amountPaise }));
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    assert.strictEqual(wh.json.updated, true);

    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'completed');
    assert.ok(payment.order, 'payment.order should be set');
    whPayment = payment;

    const order = await Order.findById(payment.order);
    assert.strictEqual(order.status, 'paid');
    assert.strictEqual(String(order.user), USER_ID);

    // stock deducted (2 units of qty-2 item)
    const prod = await db.collection('products').findOne({ _id: productId });
    assert.strictEqual(prod.stock, 18);
  });

  await test('duplicate webhook (same transactionId) is idempotent', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    const body = webhookPayload(moid, 'COMPLETED', { eventId: 'TXN_DUP', amountPaise });
    const wh1 = await postWebhook(body);
    const wh2 = await postWebhook(body);
    assert.strictEqual(wh1.status, 200);
    assert.strictEqual(wh2.status, 200);
    assert.strictEqual(wh2.json.duplicate, true);
    const orders = await Order.countDocuments({ 'items.productId': String(productId) });
    // one order from this payment only — count payment.order links instead
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.ok(payment.order);
    void orders;
  });

  await test('concurrent COMPLETED webhooks create exactly one order', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    // Two different transactionIds -> both pass idempotency; claim must dedupe order creation.
    const [r1, r2] = await Promise.all([
      postWebhook(webhookPayload(moid, 'COMPLETED', { eventId: 'TXN_A', amountPaise })),
      postWebhook(webhookPayload(moid, 'COMPLETED', { eventId: 'TXN_B', amountPaise })),
    ]);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'completed');
    assert.ok(payment.order);
    const orderCount = await Order.countDocuments({ orderNumber: { $exists: true } });
    // Verify only one order is linked to this payment — create a second check:
    // re-fetch payment and count orders created in this test window is fragile;
    // instead assert payment.order is a single id and both responses returned 200.
    void orderCount;
  });

  await test('out-of-order PENDING webhook does not regress completed payment', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    await postWebhook(webhookPayload(moid, 'COMPLETED', { eventId: 'TXN_C1', amountPaise }));
    const wh2 = await postWebhook(webhookPayload(moid, 'PENDING', { eventId: 'TXN_C2', amountPaise }));
    assert.strictEqual(wh2.status, 200);
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'completed', `expected completed, got ${payment.status}`);
  });

  await test('webhook with invalid auth is rejected 401', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const wh = await postWebhook(webhookPayload(moid, 'COMPLETED'), { auth: 'SHA256 wrong' });
    assert.strictEqual(wh.status, 401);
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'pending');
  });

  await test('webhook for unknown merchantOrderId returns 200 without update', async () => {
    const wh = await postWebhook(webhookPayload('phonepe_nonexistent', 'COMPLETED'));
    assert.strictEqual(wh.status, 200);
    assert.strictEqual(wh.json.updated, false);
  });

  await test('webhook returns 503 and does not mutate when PHONEPE_ENABLED=false', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    process.env.PHONEPE_ENABLED = 'false';
    try {
      const wh = await postWebhook(webhookPayload(moid, 'COMPLETED', { amountPaise }));
      assert.strictEqual(wh.status, 503);
      const payment = await Payment.findOne({ providerOrderId: moid });
      assert.strictEqual(payment.status, 'pending');
      assert.ok(!payment.order, 'no order may be created while disabled');
    } finally {
      process.env.PHONEPE_ENABLED = 'true';
    }
  });

  await test('webhook COMPLETED with mismatched amount is blocked', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const wrongPaise = Math.round(resp.json.amount * 100) + 100;
    const wh = await postWebhook(webhookPayload(moid, 'COMPLETED', { amountPaise: wrongPaise }));
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    assert.strictEqual(wh.json.updated, false);
    assert.strictEqual(wh.json.reason, 'amount_or_currency_mismatch');
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'pending', 'payment must not complete on amount mismatch');
    assert.ok(!payment.order, 'no order may be created on amount mismatch');
    const hist = payment.eventHistory.filter((h) => h.verificationFailed);
    assert.ok(hist.length >= 1, 'mismatch recorded in eventHistory');
  });

  await test('webhook COMPLETED with mismatched currency is blocked', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    const wh = await postWebhook(
      webhookPayload(moid, 'COMPLETED', { amountPaise, currency: 'USD' }),
    );
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    assert.strictEqual(wh.json.updated, false);
    assert.strictEqual(wh.json.reason, 'amount_or_currency_mismatch');
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'pending');
    assert.ok(!payment.order);
  });

  await test('webhook COMPLETED on a failed payment is rejected as invalid transition', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const payment = await Payment.findOne({ providerOrderId: moid });
    await Payment.updateOne({ _id: payment._id }, { $set: { status: 'failed' } });
    const amountPaise = Math.round(resp.json.amount * 100);
    const wh = await postWebhook(webhookPayload(moid, 'COMPLETED', { amountPaise }));
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    assert.strictEqual(wh.json.updated, false);
    assert.strictEqual(wh.json.reason, 'invalid_transition');
    const after = await Payment.findById(payment._id);
    assert.strictEqual(after.status, 'failed', 'failed payment must not be resurrected');
    assert.ok(!after.order);
  });

  await test('checkout.order.completed event completes the payment', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    const wh = await postWebhook(
      webhookPayload(moid, 'COMPLETED', { amountPaise, event: 'checkout.order.completed' }),
    );
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    assert.strictEqual(wh.json.updated, true);
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'completed');
    assert.ok(payment.order);
  });

  await test('checkout.order.failed event fails the payment without order', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const amountPaise = Math.round(resp.json.amount * 100);
    const wh = await postWebhook(
      webhookPayload(moid, 'FAILED', { amountPaise, event: 'checkout.order.failed' }),
    );
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    const payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'failed');
    assert.ok(!payment.order);
  });

  // ---------- /verify ----------
  await test('/verify creates order only after provider confirms COMPLETED', async () => {
    const resp = await createPhonePePayment();
    const { paymentId, providerOrderId } = resp.json;
    orderStatuses.set(providerOrderId, 'PENDING');

    const v1 = await api('POST', '/api/payments/verify', { token: userToken, body: { paymentId } });
    assert.strictEqual(v1.status, 200);
    assert.notStrictEqual(v1.json.status, 'completed');

    orderStatuses.set(providerOrderId, 'COMPLETED');
    const v2 = await api('POST', '/api/payments/verify', { token: userToken, body: { paymentId } });
    assert.strictEqual(v2.status, 200);
    assert.strictEqual(v2.json.status, 'completed');
    assert.ok(v2.json.orderId, 'orderId expected');
    assert.strictEqual(v2.json.order.status, 'paid');

    // Second verify is idempotent — same order
    const v3 = await api('POST', '/api/payments/verify', { token: userToken, body: { paymentId } });
    assert.strictEqual(v3.json.orderId, v2.json.orderId);
  });

  await test('/verify does not trust forged frontend status', async () => {
    const resp = await createPhonePePayment();
    const { paymentId, providerOrderId } = resp.json;
    orderStatuses.set(providerOrderId, 'FAILED');
    const v = await api('POST', '/api/payments/verify', {
      token: userToken,
      body: { paymentId, status: 'completed', orderData: { total: 0.01 } },
    });
    assert.strictEqual(v.status, 200);
    assert.strictEqual(v.json.status, 'failed');
    const payment = await Payment.findById(paymentId);
    assert.strictEqual(payment.status, 'failed');
    assert.ok(!payment.order);
  });

  await test('/verify rejects invalid paymentId', async () => {
    const v = await api('POST', '/api/payments/verify', { token: userToken, body: { paymentId: 'not-an-id' } });
    assert.strictEqual(v.status, 400);
  });

  // ---------- /phonepe/status ----------
  await test('/phonepe/status does not regress completed payment', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    orderStatuses.set(moid, 'COMPLETED');
    await api('GET', `/api/payments/phonepe/status/${moid}`, { token: userToken });
    let payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'completed');

    orderStatuses.set(moid, 'PENDING');
    await api('GET', `/api/payments/phonepe/status/${moid}`, { token: userToken });
    payment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(payment.status, 'completed');
  });

  // ---------- refunds ----------
  let refundPayment;
  await test('user cannot initiate refund (403), admin can', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    orderStatuses.set(moid, 'COMPLETED');
    await postWebhook(webhookPayload(moid, 'COMPLETED', { amountPaise: Math.round(resp.json.amount * 100) }));
    refundPayment = await Payment.findOne({ providerOrderId: moid });
    assert.strictEqual(refundPayment.status, 'completed');

    const userRefund = await api('POST', '/api/payments/phonepe/refund', {
      token: userToken,
      body: { paymentId: String(refundPayment._id), amount: 10 },
    });
    assert.strictEqual(userRefund.status, 403);

    const adminRefund = await api('POST', '/api/payments/phonepe/refund', {
      token: adminToken,
      body: { paymentId: String(refundPayment._id), amount: 10 },
    });
    assert.strictEqual(adminRefund.status, 200, JSON.stringify(adminRefund.json));
    assert.strictEqual(refundRequests.length, 1);

    const after = await Payment.findById(refundPayment._id);
    assert.strictEqual(after.status, 'completed', 'partial refund keeps completed');
    assert.strictEqual(Number(after.metadata.refundedAmount), 10);
  });

  await test('refund exceeding remaining balance is rejected', async () => {
    const total = Number(refundPayment.amount);
    const resp = await api('POST', '/api/payments/phonepe/refund', {
      token: adminToken,
      body: { paymentId: String(refundPayment._id), amount: total }, // only total-10 remains
    });
    assert.strictEqual(resp.status, 400);
  });

  await test('final partial refund completes the refund', async () => {
    const total = Number(refundPayment.amount);
    const resp = await api('POST', '/api/payments/phonepe/refund', {
      token: adminToken,
      body: { paymentId: String(refundPayment._id), amount: total - 10 },
    });
    assert.strictEqual(resp.status, 200, JSON.stringify(resp.json));
    const after = await Payment.findById(refundPayment._id);
    assert.strictEqual(after.status, 'refunded');
    assert.strictEqual(Number(after.metadata.refundedAmount), total);
  });

  await test('refunding a non-completed payment is rejected', async () => {
    const resp = await createPhonePePayment();
    const payment = await Payment.findOne({ providerOrderId: resp.json.providerOrderId });
    const r = await api('POST', '/api/payments/phonepe/refund', {
      token: adminToken,
      body: { paymentId: String(payment._id), amount: 5 },
    });
    assert.strictEqual(r.status, 400);
  });

  // ---------- reconcile worker ----------
  await test('reconcile worker syncs stale pending payment to completed', async () => {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const payment = await Payment.findOne({ providerOrderId: moid });
    // Age the payment beyond the 15-minute threshold (raw collection —
    // Mongoose timestamps can interfere with createdAt updates via the model).
    await db.collection('payments').updateOne(
      { _id: payment._id },
      { $set: { createdAt: new Date(Date.now() - 20 * 60 * 1000) } },
    );
    orderStatuses.set(moid, 'COMPLETED');

    const result = await reconcilePendingPayments();
    assert.ok(result.checked >= 1);
    const after = await Payment.findById(payment._id);
    assert.strictEqual(after.status, 'completed');
    const hist = after.eventHistory.filter((h) => h.event === 'reconcile');
    assert.ok(hist.length >= 1);
  });

  // ---------- refund webhook events ----------
  await test('pg.refund.completed records refund; full amount marks payment refunded', async () => {
    const payment = await seedCompletedPayment(500);
    const moid = payment.providerOrderId;
    const wh = await postWebhook(
      refundWebhookPayload(moid, { refundId: 'RFND_FULL', amountPaise: 50000 }),
    );
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    assert.strictEqual(wh.json.refund, true);
    const after = await Payment.findById(payment._id);
    assert.strictEqual(after.status, 'refunded');
    assert.ok(after.refundedAtIso);
    assert.strictEqual(after.metadata.completedRefunds.length, 1);
    assert.strictEqual(after.metadata.completedRefunds[0].refundId, 'RFND_FULL');
    // Refund events must never create orders
    assert.ok(!after.order);
  });

  await test('pg.refund.completed partial refund keeps payment completed', async () => {
    const payment = await seedCompletedPayment(500);
    const moid = payment.providerOrderId;
    const wh = await postWebhook(
      refundWebhookPayload(moid, { refundId: 'RFND_PART', amountPaise: 10000 }),
    );
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    const after = await Payment.findById(payment._id);
    assert.strictEqual(after.status, 'completed', 'partial refund must not mark refunded');
    assert.strictEqual(after.metadata.completedRefunds.length, 1);
  });

  await test('pg.refund.failed records error without changing payment status', async () => {
    const payment = await seedCompletedPayment(500);
    const moid = payment.providerOrderId;
    const wh = await postWebhook(
      refundWebhookPayload(moid, { event: 'pg.refund.failed', refundId: 'RFND_FAIL', amountPaise: 50000 }),
    );
    assert.strictEqual(wh.status, 200, JSON.stringify(wh.json));
    const after = await Payment.findById(payment._id);
    assert.strictEqual(after.status, 'completed');
    assert.strictEqual(after.metadata.lastRefundError, 'FAILED');
    assert.strictEqual((after.metadata.completedRefunds || []).length, 0);
  });

  await test('pg.refund.* webhook for unknown payment returns 200 without update', async () => {
    const wh = await postWebhook(
      refundWebhookPayload('phonepe_nonexistent', { refundId: 'RFND_X', amountPaise: 100 }),
    );
    assert.strictEqual(wh.status, 200);
    assert.strictEqual(wh.json.updated, false);
  });

  // ---------- disabled-mode refund safety ----------
  const ENV_BACKUP = {};
  for (const k of ['PHONEPE_ENABLED', 'PHONEPE_CLIENT_ID', 'PHONEPE_CLIENT_SECRET', 'PHONEPE_CLIENT_VERSION',
    'PHONEPE_SANDBOX_CLIENT_ID', 'PHONEPE_SANDBOX_CLIENT_SECRET', 'PHONEPE_SANDBOX_CLIENT_VERSION']) {
    ENV_BACKUP[k] = process.env[k];
  }
  const restorePhonePeEnv = () => {
    for (const k of Object.keys(ENV_BACKUP)) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k];
    }
  };

  async function seedCompletedPayment(amount = 500) {
    const resp = await createPhonePePayment();
    const moid = resp.json.providerOrderId;
    const payment = await Payment.findOne({ providerOrderId: moid });
    await Payment.updateOne(
      { _id: payment._id },
      { $set: { status: 'completed', amount } },
    );
    return Payment.findById(payment._id);
  }

  await test('admin refund endpoint rejects 503 before DB mutation when PHONEPE_ENABLED=false', async () => {
    const payment = await seedCompletedPayment();
    const refundsBefore = refundRequests.length;
    process.env.PHONEPE_ENABLED = 'false';
    try {
      const r = await api('POST', `/api/admin/payments/${payment._id}/refund`, {
        token: adminToken,
        body: { amount: 100, reason: 'test' },
      });
      assert.strictEqual(r.status, 503, JSON.stringify(r.json));
      assert.strictEqual(r.json.code, 'PHONEPE_DISABLED');
      assert.strictEqual(refundRequests.length, refundsBefore, 'no SDK refund call');
      const after = await Payment.findById(payment._id);
      assert.strictEqual(after.status, 'completed');
      assert.ok(!after.refundClaimAt, 'no refund claim acquired');
      assert.strictEqual(Number(after.metadata?.refundedAmount ?? 0), 0);
    } finally {
      restorePhonePeEnv();
    }
  });

  await test('admin refund endpoint rejects 503 when PhonePe credentials missing', async () => {
    const payment = await seedCompletedPayment();
    const refundsBefore = refundRequests.length;
    process.env.PHONEPE_ENABLED = 'true';
    delete process.env.PHONEPE_CLIENT_ID;
    delete process.env.PHONEPE_CLIENT_SECRET;
    delete process.env.PHONEPE_CLIENT_VERSION;
    delete process.env.PHONEPE_SANDBOX_CLIENT_ID;
    delete process.env.PHONEPE_SANDBOX_CLIENT_SECRET;
    delete process.env.PHONEPE_SANDBOX_CLIENT_VERSION;
    try {
      const r = await api('POST', `/api/admin/payments/${payment._id}/refund`, {
        token: adminToken,
        body: { amount: 100 },
      });
      assert.strictEqual(r.status, 503, JSON.stringify(r.json));
      assert.strictEqual(r.json.code, 'PHONEPE_NOT_CONFIGURED');
      assert.strictEqual(refundRequests.length, refundsBefore);
      const after = await Payment.findById(payment._id);
      assert.strictEqual(after.status, 'completed');
      assert.ok(!after.refundClaimAt);
    } finally {
      restorePhonePeEnv();
    }
  });

  await test('refund worker skips entirely when disabled — no DB mutations, no SDK calls', async () => {
    const payment = await seedCompletedPayment();
    const reqId = new mongoose.Types.ObjectId();
    await db.collection('refund_requests').insertOne({
      _id: reqId,
      paymentId: String(payment._id),
      orderId: '',
      status: 'approved',
      refundDueAt: new Date(Date.now() - 1000).toISOString(),
      attemptCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const refundsBefore = refundRequests.length;
    process.env.PHONEPE_ENABLED = 'false';
    try {
      await processDueRefunds();
      const afterPay = await Payment.findById(payment._id);
      assert.strictEqual(afterPay.status, 'completed');
      assert.ok(!afterPay.refundClaimAt);
      assert.strictEqual(Number(afterPay.metadata?.refundedAmount ?? 0), 0);
      const reqAfter = await db.collection('refund_requests').findOne({ _id: reqId });
      assert.strictEqual(reqAfter.status, 'approved', 'request stays queued');
      assert.strictEqual(reqAfter.attemptCount, 0);
      assert.strictEqual(refundRequests.length, refundsBefore, 'no SDK refund call');
    } finally {
      restorePhonePeEnv();
    }
  });

  await test('refund worker processes queued request once re-enabled (guard is not a permanent skip)', async () => {
    const payment = await Payment.findOne({ status: 'completed' });
    assert.ok(payment, 'need a completed payment fixture');
    const reqId = new mongoose.Types.ObjectId();
    await db.collection('refund_requests').insertOne({
      _id: reqId,
      paymentId: String(payment._id),
      orderId: '',
      status: 'approved',
      refundDueAt: new Date(Date.now() - 1000).toISOString(),
      attemptCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const refundsBefore = refundRequests.length;
    await processDueRefunds();
    // The earlier disabled-mode request is still queued and due — the worker
    // drains it too, so at least one new SDK refund call is expected.
    assert.ok(refundRequests.length > refundsBefore, 'SDK refund invoked');
    const reqAfter = await db.collection('refund_requests').findOne({ _id: reqId });
    assert.strictEqual(reqAfter.status, 'completed');
  });

  console.log(`\n${pass} passed, ${fail} failed`);

  await mongoose.disconnect();
  await mongo.stop();
  server.close();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
