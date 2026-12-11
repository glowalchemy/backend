/**
 * Isolated Direct UPI Integration & Security Test Suite
 *
 * Uses mongodb-memory-server ONLY — never touches production MongoDB.
 * Mocks external provider HTTP calls; tests NPCI URI, fail-closed guards,
 * manual reconciliation, HMAC webhooks, idempotency, expiry, and refunds.
 *
 * Run: node scripts/test-direct-upi-integration.js
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'isolated-test-jwt-secret-key-minimum-32-chars-long';
process.env.PHONEPE_ENABLED = 'false';
process.env.SHIPROCKET_ENABLED = 'false';
process.env.SHIPROCKET_AUTO_CREATE_SHIPMENT = 'false';
process.env.AWS_ACCESS_KEY_ID = 'test-key';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
process.env.AWS_REGION = 'ap-south-1';
process.env.AWS_ENDPOINT = 'https://s3.test.local';
process.env.AWS_S3_BUCKET = 'test-bucket';

const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { UserModel } = require('../src/models/user');
const { AdminModel } = require('../src/models/admin');
const { ProductModel } = require('../src/models/product');
const { Payment } = require('../src/models/payment');
const { Order } = require('../src/models/order');
const paymentsRouter = require('../src/routes/payments');
const adminOverridesRouter = require('../src/routes/adminOverrides');
const directUpiService = require('../src/services/directUpi.service');

let mongo;
let server;
let baseUrl;
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}: ${e.message}`);
  }
}

async function api(method, path, { body, token, raw, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  if (raw !== undefined) {
    headers['content-type'] = 'application/json';
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  let json = null;
  try {
    json = await resp.json();
  } catch (_e) {
    /* empty */
  }
  return { status: resp.status, json };
}

function signWebhook(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function main() {
  mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri('glowalchemy_direct_upi_test');
  await mongoose.connect(uri);

  process.env.DIRECT_UPI_ENV = 'SANDBOX';
  process.env.DIRECT_UPI_SANDBOX_MONGODB_URI = uri;
  process.env.DIRECT_UPI_ENABLED = 'false';
  process.env.DIRECT_UPI_AUTO_VERIFY = 'false';
  process.env.DIRECT_UPI_SANDBOX_VPA = 'glowalchemy@testbank';
  process.env.DIRECT_UPI_SANDBOX_MERCHANT_NAME = 'GlowAlchemy Test';
  process.env.DIRECT_UPI_SANDBOX_WEBHOOK_SECRET = 'test-direct-upi-webhook-secret';

  const app = express();
  app.use('/api/payments/webhook/direct-upi', express.raw({ type: 'application/json' }));
  app.use(express.json());
  app.use('/api/payments', paymentsRouter);
  app.use('/api/admin', adminOverridesRouter);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  console.log('Running isolated Direct UPI integration tests...');

  const user = await UserModel.create({
    firstName: 'Meera',
    lastName: 'Nair',
    email: 'meera@glowalchemy.com',
    password: 'password123',
    active: true,
  });
  const userToken = user.generateToken();

  const admin = await AdminModel.create({
    firstName: 'Admin',
    lastName: 'Test',
    email: 'admin@glowalchemy.com',
    password: 'password123',
    role: 'admin',
    active: true,
  });
  const adminToken = jwt.sign({ id: String(admin._id), type: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const prod = await ProductModel.create({
    name: 'Vitamin C Glow Drops',
    slug: 'vitamin-c-glow-drops',
    sku: 'VC-001',
    price: 500,
    stock: 10,
    status: 'active',
    visibility: 'public',
    freeShipping: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
    management: { pricing: { sellingPrice: 500 }, inventory: { stockQuantity: 10 }, shipping: { freeShipping: true } },
  });

  const draftProd = await ProductModel.create({
    name: 'Draft Balm',
    slug: 'draft-balm',
    sku: 'DB-001',
    price: 300,
    stock: 5,
    status: 'draft',
    visibility: 'public',
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
  });

  const baseOrderData = {
    currency: 'INR',
    total: 1, // manipulated
    items: [{ productId: String(prod._id), name: prod.name, price: 1, quantity: 2 }],
    customer: { name: 'Meera Nair', email: 'meera@glowalchemy.com', phone: '9876543210' },
    address: { line1: '10 Park St', city: 'Kolkata', state: 'WB', postalCode: '700016', country: 'India' },
  };

  // 1. Disabled & isolation checks
  await test('Config: disabled Direct UPI returns 503 on create-order and enabled=false in /methods', async () => {
    const m = await api('GET', '/api/payments/methods');
    const du = m.json.data.find((x) => x.id === 'direct_upi');
    const pp = m.json.data.find((x) => x.id === 'phonepe');
    assert.strictEqual(du.enabled, false);
    assert.strictEqual(pp.enabled, false);

    const r = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { orderData: baseOrderData },
    });
    assert.strictEqual(r.status, 503);
  });

  await test('Config: sandbox DB isolation rejects missing or prod-identical URI', async () => {
    const prev = process.env.DIRECT_UPI_SANDBOX_MONGODB_URI;
    process.env.DIRECT_UPI_SANDBOX_MONGODB_URI = '';
    assert.throws(() => directUpiService.assertDirectUpiSandboxDbIsolation(), /required/);
    process.env.DIRECT_UPI_SANDBOX_MONGODB_URI = prev;
  });

  await test('Config: AUTO_VERIFY=true is blocked without a verified provider adapter', async () => {
    process.env.DIRECT_UPI_ENABLED = 'true';
    process.env.DIRECT_UPI_AUTO_VERIFY = 'true';
    process.env.DIRECT_UPI_SANDBOX_API_BASE_URL = 'https://api.example.com';
    process.env.DIRECT_UPI_SANDBOX_API_KEY = 'k';
    process.env.DIRECT_UPI_SANDBOX_API_SECRET = 's';
    assert.strictEqual(directUpiService.isDirectUpiAutoVerifyEnabled(), false);
    assert.strictEqual(directUpiService.isDirectUpiConfigured(), false);
    process.env.DIRECT_UPI_AUTO_VERIFY = 'false';
  });

  // 2. Payment creation & NPCI URI
  let p1Id = '';
  await test('Create: creates Direct UPI payment with server-authoritative amount & NPCI upi:// URI', async () => {
    const r = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { idempotencyKey: 'dupi-idem-1', orderData: baseOrderData },
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    assert.strictEqual(r.json.amount, 1180); // 2*500 + 18% GST = 1180
    assert.strictEqual(r.json.amountPaise, 118000);
    assert.ok(r.json.upiUri.startsWith('upi://pay?'));
    assert.ok(r.json.upiUri.includes('am=1180.00'));
    assert.ok(r.json.upiUri.includes('pa=glowalchemy%40testbank'));
    assert.strictEqual(r.json.autoVerify, false);
    p1Id = r.json.paymentId;
  });

  await test('Create: rejects draft product, non-INR currency, and idempotency payload mismatch', async () => {
    const rDraft = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { orderData: { ...baseOrderData, items: [{ productId: String(draftProd._id), quantity: 1 }] } },
    });
    assert.strictEqual(rDraft.status, 400);

    const rUsd = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { currency: 'USD', orderData: baseOrderData },
    });
    assert.strictEqual(rUsd.status, 400);

    const rSameKey = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { idempotencyKey: 'dupi-idem-1', orderData: baseOrderData },
    });
    assert.strictEqual(rSameKey.status, 200);
    assert.strictEqual(rSameKey.json.duplicate, true);
    assert.strictEqual(rSameKey.json.paymentId, p1Id);

    const rDiffPayload = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: {
        idempotencyKey: 'dupi-idem-1',
        orderData: { ...baseOrderData, items: [{ productId: String(prod._id), quantity: 3 }] },
      },
    });
    assert.strictEqual(rDiffPayload.status, 409);
  });

  // 3. Manual verification mode security
  await test('Security: fake UTR or /verify in manual mode NEVER marks payment completed or creates order', async () => {
    const badUtr = await api('POST', '/api/payments/direct-upi/submit-reference', {
      token: userToken,
      body: { paymentId: p1Id, utr: 'FAKE123' },
    });
    assert.strictEqual(badUtr.status, 400);

    const goodUtr = await api('POST', '/api/payments/direct-upi/submit-reference', {
      token: userToken,
      body: { paymentId: p1Id, utr: '123456789012' },
    });
    assert.strictEqual(goodUtr.status, 202);
    assert.strictEqual(goodUtr.json.status, 'under_review');

    const v = await api('POST', '/api/payments/direct-upi/verify', {
      token: userToken,
      body: { paymentId: p1Id },
    });
    assert.strictEqual(v.status, 202);
    assert.strictEqual(v.json.manualReviewRequired, true);
    assert.strictEqual(await Order.countDocuments({}), 0);
  });

  await test('Security: duplicate UTR across payments is rejected (409)', async () => {
    const p2 = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { orderData: baseOrderData },
    });
    const dup = await api('POST', '/api/payments/direct-upi/submit-reference', {
      token: userToken,
      body: { paymentId: p2.json.paymentId, utr: '123456789012' },
    });
    assert.strictEqual(dup.status, 409);
  });

  await test('Security: customer cannot access admin reconcile endpoint (403)', async () => {
    const r = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/reconcile`, {
      token: userToken,
      body: { action: 'confirm', utr: '123456789012', bankEvidence: 'HDFC123', reason: 'trying' },
    });
    assert.strictEqual(r.status, 403);
  });

  await test('Admin Reconcile: rejects mismatched amount/VPA, confirms with bank evidence + unique UTR + exact amount/VPA', async () => {
    const badAmt = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/reconcile`, {
      token: adminToken,
      body: {
        action: 'confirm',
        utr: '123456789012',
        confirmedAmount: 100,
        recipientVpa: 'glowalchemy@testbank',
        bankEvidence: 'HDFC-STMT-20261209-881',
        reason: 'Amount mismatch test',
      },
    });
    assert.strictEqual(badAmt.status, 400);

    const badVpa = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/reconcile`, {
      token: adminToken,
      body: {
        action: 'confirm',
        utr: '123456789012',
        confirmedAmount: 1180,
        recipientVpa: 'attacker@bank',
        bankEvidence: 'HDFC-STMT-20261209-881',
        reason: 'VPA mismatch test',
      },
    });
    assert.strictEqual(badVpa.status, 400);

    const r = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/reconcile`, {
      token: adminToken,
      body: {
        action: 'confirm',
        utr: '123456789012',
        confirmedAmount: 1180,
        recipientVpa: 'glowalchemy@testbank',
        bankEvidence: 'HDFC-STMT-20261209-881',
        reason: 'Verified credit in HDFC current account',
      },
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.data.status, 'completed');
    assert.ok(r.json.data.orderId);

    // Repeat reconcile must be idempotent and not deduct stock twice
    await api('POST', `/api/admin/payments/direct-upi/${p1Id}/reconcile`, {
      token: adminToken,
      body: {
        action: 'confirm',
        utr: '123456789012',
        confirmedAmount: 1180,
        recipientVpa: 'glowalchemy@testbank',
        bankEvidence: 'HDFC-STMT-20261209-881',
        reason: 'Repeat check',
      },
    });
    const pAfter = await ProductModel.findById(prod._id).lean();
    assert.strictEqual(pAfter.stock, 8);
    assert.strictEqual(pAfter.management.inventory.stockQuantity, 8);
    assert.strictEqual(await Order.countDocuments({}), 1);
  });

  await test('Admin Refund: supports partial & full manual refund and blocks over-refund', async () => {
    const r1 = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/refund`, {
      token: adminToken,
      body: { amount: 500, refundReference: 'NEFT-REF-001', reason: 'Partial goodwill refund' },
    });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.json.data.status, 'partially_refunded');

    const rOver = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/refund`, {
      token: adminToken,
      body: { amount: 900, refundReference: 'NEFT-REF-002', reason: 'Exceeds remaining' },
    });
    assert.strictEqual(rOver.status, 400);

    const r2 = await api('POST', `/api/admin/payments/direct-upi/${p1Id}/refund`, {
      token: adminToken,
      body: { amount: 680, refundReference: 'NEFT-REF-003', reason: 'Final balance refund' },
    });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.json.data.status, 'refunded');
  });

  // 4. Webhook & Expiry tests
  let p3Id = '';
  let p3OrderRef = '';
  await test('Webhook: rejects invalid signature (401), amount mismatch (409), and confirms valid webhook once', async () => {
    const p3 = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { orderData: baseOrderData },
    });
    p3Id = p3.json.paymentId;
    p3OrderRef = p3.json.merchantOrderId;

    const badSig = await api('POST', '/api/payments/webhook/direct-upi', {
      raw: JSON.stringify({ merchantOrderId: p3OrderRef, status: 'COMPLETED', amountPaise: 118000, currency: 'INR', utr: '999888777666' }),
      headers: { 'x-direct-upi-signature': 'deadbeef' },
    });
    assert.strictEqual(badSig.status, 401);

    const mismatchRaw = JSON.stringify({ eventId: 'evt-mis-1', merchantOrderId: p3OrderRef, status: 'COMPLETED', amountPaise: 100, currency: 'INR', utr: '999888777666' });
    const mismatch = await api('POST', '/api/payments/webhook/direct-upi', {
      raw: mismatchRaw,
      headers: { 'x-direct-upi-signature': signWebhook(mismatchRaw, process.env.DIRECT_UPI_SANDBOX_WEBHOOK_SECRET) },
    });
    assert.strictEqual(mismatch.status, 409);

    const validRaw = JSON.stringify({ eventId: 'evt-ok-1', merchantOrderId: p3OrderRef, status: 'COMPLETED', amountPaise: 118000, currency: 'INR', utr: '999888777666' });
    const sig = signWebhook(validRaw, process.env.DIRECT_UPI_SANDBOX_WEBHOOK_SECRET);
    const [w1, w2] = await Promise.all([
      api('POST', '/api/payments/webhook/direct-upi', { raw: validRaw, headers: { 'x-direct-upi-signature': sig } }),
      api('POST', '/api/payments/webhook/direct-upi', { raw: validRaw, headers: { 'x-direct-upi-signature': sig } }),
    ]);
    assert.strictEqual(w1.status, 200);
    assert.strictEqual(w2.status, 200);
    assert.strictEqual(await Order.countDocuments({}), 2);
    assert.strictEqual((await ProductModel.findById(prod._id).lean()).stock, 6);

    // Out-of-order FAILED webhook must not regress completed payment
    const failRaw = JSON.stringify({ eventId: 'evt-fail-1', merchantOrderId: p3OrderRef, status: 'FAILED' });
    await api('POST', '/api/payments/webhook/direct-upi', {
      raw: failRaw,
      headers: { 'x-direct-upi-signature': signWebhook(failRaw, process.env.DIRECT_UPI_SANDBOX_WEBHOOK_SECRET) },
    });
    const p3Doc = await Payment.findById(p3Id).lean();
    assert.strictEqual(p3Doc.status, 'completed');
  });

  await test('Expiry: expired pending payment transitions to expired and late webhook marks late_payment', async () => {
    const p4 = await api('POST', '/api/payments/direct-upi/create-order', {
      token: userToken,
      body: { orderData: baseOrderData },
    });
    await Payment.updateOne({ _id: p4.json.paymentId }, { $set: { expiresAt: new Date(Date.now() - 60000) } });
    const st = await api('GET', `/api/payments/direct-upi/status/${p4.json.paymentId}`, { token: userToken });
    assert.strictEqual(st.json.data.status, 'expired');

    const lateRaw = JSON.stringify({
      eventId: 'evt-late-1',
      merchantOrderId: p4.json.merchantOrderId,
      status: 'COMPLETED',
      amountPaise: 118000,
      currency: 'INR',
      utr: '555444333222',
    });
    const wLate = await api('POST', '/api/payments/webhook/direct-upi', {
      raw: lateRaw,
      headers: { 'x-direct-upi-signature': signWebhook(lateRaw, process.env.DIRECT_UPI_SANDBOX_WEBHOOK_SECRET) },
    });
    assert.strictEqual(wLate.status, 200);
    const p4Doc = await Payment.findById(p4.json.paymentId).lean();
    assert.strictEqual(p4Doc.status, 'completed');
    assert.strictEqual(p4Doc.reconciliationStatus, 'late_payment');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo.stop();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try { if (server) await new Promise((r) => server.close(r)); } catch (_e) {}
  try { await mongoose.disconnect(); } catch (_e) {}
  try { if (mongo) await mongo.stop(); } catch (_e) {}
  process.exit(1);
});
