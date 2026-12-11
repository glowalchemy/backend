/**
 * Isolated Regression & Concurrency Test Suite for GlowAlchemy E-Commerce Audit
 *
 * Uses mongodb-memory-server ONLY — never touches production MongoDB.
 * Disables PhonePe and Shiprocket outbound calls.
 *
 * Run: node scripts/test-ecommerce-audit-regression.js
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
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { UserModel } = require('../src/models/user');
const { AdminModel } = require('../src/models/admin');
const { ProductModel } = require('../src/models/product');
const { Order } = require('../src/models/order');
const authRouter = require('../src/routes/auth');
const ordersRouter = require('../src/routes/simple-orders');
const cartRouter = require('../src/routes/cart');
const paymentsRouter = require('../src/routes/payments');
const shippingRouter = require('../src/routes/shipping');
const notificationsRouter = require('../src/routes/notifications');
const { NotificationModel } = require('../src/models/notification');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');
const { standardizeErrorResponses } = require('../src/middleware/responseErrors');
const requestContext = require('../src/middleware/requestContext');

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

async function api(method, path, { body, token } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await resp.json();
  } catch (_e) {
    /* empty */
  }
  return { status: resp.status, json };
}

async function main() {
  mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri('glowalchemy_audit_isolated_test');
  assert(uri.includes('127.0.0.1') || uri.includes('localhost'), 'Must be isolated local MongoMemoryServer');
  await mongoose.connect(uri);

  const app = express();
  app.use(requestContext);
  app.use(standardizeErrorResponses);
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/cart', cartRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/shipping', shippingRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  console.log('Running isolated e-commerce audit regression tests...');

  // Seed admin
  const admin = await AdminModel.create({
    firstName: 'Admin',
    lastName: 'User',
    email: 'admin@glowalchemy.com',
    password: 'password123',
    role: 'admin',
    active: true,
  });
  const adminToken = jwt.sign({ id: String(admin._id), type: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  // Seed products
  const activeProd = await ProductModel.create({
    name: 'Glow Radiance Serum',
    slug: 'glow-radiance-serum',
    sku: 'GLOW-001',
    price: 500,
    stock: 10,
    status: 'active',
    visibility: 'public',
    codAvailable: true,
    codCharge: 40,
    freeShipping: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
    management: {
      pricing: { sellingPrice: 500 },
      inventory: { stockQuantity: 10 },
      shipping: { codAvailable: true, codCharge: 40, freeShipping: true },
    },
  });

  const limitedProd = await ProductModel.create({
    name: 'Limited Night Cream',
    slug: 'limited-night-cream',
    sku: 'GLOW-002',
    price: 800,
    stock: 2,
    status: 'active',
    visibility: 'public',
    codAvailable: true,
    freeShipping: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
    management: {
      pricing: { sellingPrice: 800 },
      inventory: { stockQuantity: 2 },
      shipping: { codAvailable: true, freeShipping: true },
    },
  });

  const zeroStockProd = await ProductModel.create({
    name: 'Sold Out Cleanser',
    slug: 'sold-out-cleanser',
    sku: 'GLOW-003',
    price: 300,
    stock: 0,
    status: 'active',
    visibility: 'public',
    codAvailable: true,
    freeShipping: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
  });

  const draftProd = await ProductModel.create({
    name: 'Draft Moisturizer',
    slug: 'draft-moisturizer',
    sku: 'GLOW-004',
    price: 400,
    stock: 10,
    status: 'draft',
    visibility: 'public',
    codAvailable: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
  });

  const privateProd = await ProductModel.create({
    name: 'Private Toner',
    slug: 'private-toner',
    sku: 'GLOW-005',
    price: 400,
    stock: 10,
    status: 'active',
    visibility: 'private',
    codAvailable: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
  });

  const qaProd = await ProductModel.create({
    name: 'QA Rosemary Test Product',
    slug: 'qa-rosemary-test-product',
    sku: 'QA-TEST-01',
    price: 100,
    stock: 10,
    status: 'active',
    visibility: 'public',
    codAvailable: true,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
  });

  // ==================== AUTHENTICATION TESTS ====================
  let userToken = '';
  let userId = '';

  await test('Auth: valid registration with empty optional phone & modern TLD (.online)', async () => {
    const r = await api('POST', '/api/auth/register', {
      body: {
        firstName: 'Ananya',
        lastName: 'Sharma',
        email: 'ananya.sharma+vip@glowshop.online',
        phone: '',
        password: 'password123',
      },
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    assert.strictEqual(r.json.data.user.email, 'ananya.sharma+vip@glowshop.online');
    assert.strictEqual(r.json.data.user.emailVerified, false);
    assert.strictEqual(r.json.data.user.phoneVerified, false);
    userToken = r.json.data.token;
    userId = r.json.data.user._id;
  });

  await test('Auth: login with exact non-Gmail +alias email succeeds', async () => {
    const r = await api('POST', '/api/auth/login', {
      body: { identifier: 'ananya.sharma+vip@glowshop.online', password: 'password123' },
    });
    assert.strictEqual(r.status, 200);
  });

  await test('Auth: legacy normalized Gmail user can login with dotted/plus Gmail', async () => {
    await UserModel.create({
      firstName: 'Legacy',
      lastName: 'User',
      email: 'legacyuser@gmail.com',
      password: 'password123',
      active: true,
    });
    const r = await api('POST', '/api/auth/login', {
      body: { identifier: 'legacy.user+promo@gmail.com', password: 'password123' },
    });
    assert.strictEqual(r.status, 200);
  });

  await test('Auth: duplicate email returns 409', async () => {
    const r = await api('POST', '/api/auth/register', {
      body: {
        firstName: 'Ananya',
        lastName: 'Duplicate',
        email: 'ananya.sharma+vip@glowshop.online',
        password: 'password123',
      },
    });
    assert.strictEqual(r.status, 409);
  });

  await test('Auth: concurrent registrations with same email allow only 1', async () => {
    const payload = {
      firstName: 'Race',
      lastName: 'User',
      email: 'race@glowshop.online',
      password: 'password123',
    };
    const results = await Promise.all([
      api('POST', '/api/auth/register', { body: payload }),
      api('POST', '/api/auth/register', { body: payload }),
    ]);
    const codes = results.map((x) => x.status).sort();
    assert.deepStrictEqual(codes, [201, 409]);
  });

  await test('Auth: admin token rejected on customer /api/auth/me (403)', async () => {
    const r = await api('GET', '/api/auth/me', { token: adminToken });
    assert.strictEqual(r.status, 403);
  });

  await test('Auth: existing token for deactivated user is rejected (401)', async () => {
    const deactUser = await UserModel.create({
      firstName: 'Deact',
      lastName: 'User',
      email: 'deact@glowshop.online',
      password: 'password123',
      active: true,
    });
    const tok = deactUser.generateToken();
    await UserModel.updateOne({ _id: deactUser._id }, { $set: { active: false } });
    const r = await api('GET', '/api/auth/me', { token: tok });
    assert.strictEqual(r.status, 401);
  });

  await test('Auth: profile phone update normalizes and resets phoneVerified to false', async () => {
    const r = await api('PUT', '/api/auth/me', {
      token: userToken,
      body: { phone: '+91 98765 43210' },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.data.phone, '9876543210');
    assert.strictEqual(r.json.data.phoneVerified, false);
  });

  // ==================== CART & PAYMENT AVAILABILITY TESTS ====================
  await test('Cart: POST /api/cart/add ignores client price and uses DB price', async () => {
    const r = await api('POST', '/api/cart/add', {
      token: userToken,
      body: { productId: String(activeProd._id), quantity: 2, price: 1 },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.items[0].price, 500);
    assert.strictEqual(r.json.totalAmount, 1000);
  });

  await test('Cart: rejects out-of-stock and draft products', async () => {
    const r1 = await api('POST', '/api/cart/add', {
      token: userToken,
      body: { productId: String(zeroStockProd._id), quantity: 1 },
    });
    assert.strictEqual(r1.status, 409);

    const r2 = await api('POST', '/api/cart/add', {
      token: userToken,
      body: { productId: String(draftProd._id), quantity: 1 },
    });
    assert.strictEqual(r2.status, 404);
  });

  await test('Payments: /api/payments/methods reports phonepe enabled=false when PHONEPE_ENABLED=false', async () => {
    const r = await api('GET', '/api/payments/methods');
    assert.strictEqual(r.status, 200);
    const phonepe = r.json.data.find((m) => m.id === 'phonepe');
    assert.strictEqual(phonepe.enabled, false);
  });

  await test('Payments: create-order returns 503 when disabled without creating order or deducting stock', async () => {
    const before = await ProductModel.findById(activeProd._id).lean();
    const r = await api('POST', '/api/payments/create-order', {
      token: userToken,
      body: {
        amount: 1180,
        currency: 'INR',
        provider: 'phonepe',
        orderData: {
          paymentMethod: 'phonepe',
          items: [{ productId: String(activeProd._id), name: activeProd.name, price: 1, quantity: 2 }],
          customer: { name: 'Ananya', email: 'a@b.com', phone: '9876543210' },
          address: { line1: '123 St', city: 'Mumbai', state: 'MH', postalCode: '400001' },
        },
      },
    });
    assert.strictEqual(r.status, 503);
    const after = await ProductModel.findById(activeProd._id).lean();
    assert.strictEqual(after.stock, before.stock);
    const orders = await Order.countDocuments({});
    assert.strictEqual(orders, 0);
  });

  // ==================== ORDER & INVENTORY INTEGRITY TESTS ====================
  const baseAddress = { line1: '123 MG Road', city: 'Mumbai', state: 'MH', postalCode: '400001', country: 'India' };
  const baseCustomer = { name: 'Ananya Sharma', email: 'ananya.sharma+vip@glowshop.online', phone: '9876543210' };

  await test('Orders: rejects zero-stock, draft, private, QA products, and non-integer qty', async () => {
    for (const bad of [zeroStockProd, draftProd, privateProd, qaProd]) {
      const r = await api('POST', '/api/orders/cod', {
        token: userToken,
        body: {
          items: [{ productId: String(bad._id), quantity: 1 }],
          customer: baseCustomer,
          address: baseAddress,
        },
      });
      assert.ok(r.status === 400 || r.status === 409, `Expected 400/409 for ${bad.name}, got ${r.status}`);
    }
    const rQty = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        items: [{ productId: String(activeProd._id), quantity: 1.5 }],
        customer: baseCustomer,
        address: baseAddress,
      },
    });
    assert.strictEqual(rQty.status, 400);
  });

  await test('Orders: multi-product order rolls back all stock when one item has insufficient stock', async () => {
    const beforeActive = (await ProductModel.findById(activeProd._id).lean()).stock;
    const beforeLimited = (await ProductModel.findById(limitedProd._id).lean()).stock;
    const r = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        items: [
          { productId: String(activeProd._id), quantity: 2 },
          { productId: String(limitedProd._id), quantity: 5 }, // exceeds stock 2
        ],
        customer: baseCustomer,
        address: baseAddress,
      },
    });
    assert.strictEqual(r.status, 409);
    const afterActive = (await ProductModel.findById(activeProd._id).lean()).stock;
    const afterLimited = (await ProductModel.findById(limitedProd._id).lean()).stock;
    assert.strictEqual(afterActive, beforeActive, 'Active product stock must not be partially deducted');
    assert.strictEqual(afterLimited, beforeLimited);
  });

  let createdOrderId = '';
  await test('Orders: COD order uses server-authoritative pricing & deducts stock atomically', async () => {
    const r = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        clientRequestId: 'idem-cod-001',
        subtotal: 1, // manipulated client total
        total: 1,
        items: [{ productId: String(activeProd._id), quantity: 2, price: 1 }],
        customer: baseCustomer,
        address: baseAddress,
      },
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.json));
    createdOrderId = r.json.id;

    const orderDoc = await mongoose.connection.db.collection('orders').findOne({ _id: new mongoose.Types.ObjectId(createdOrderId) });
    assert.strictEqual(orderDoc.subtotal, 1000);
    assert.strictEqual(orderDoc.tax, 180);
    assert.strictEqual(orderDoc.codCharge, 80);
    assert.strictEqual(orderDoc.total, 1260);
    assert.ok(orderDoc.stockAdjustedAt);

    const p = await ProductModel.findById(activeProd._id).lean();
    assert.strictEqual(p.stock, 8);
    assert.strictEqual(p.management.inventory.stockQuantity, 8);
  });

  await test('Orders: duplicate clientRequestId returns existing order; different payload returns 409', async () => {
    const dup = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        clientRequestId: 'idem-cod-001',
        items: [{ productId: String(activeProd._id), quantity: 2 }],
        customer: baseCustomer,
        address: baseAddress,
      },
    });
    assert.strictEqual(dup.status, 200);
    assert.strictEqual(dup.json.duplicate, true);
    assert.strictEqual(dup.json.id, createdOrderId);

    const mismatch = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        clientRequestId: 'idem-cod-001',
        items: [{ productId: String(activeProd._id), quantity: 3 }],
        customer: baseCustomer,
        address: baseAddress,
      },
    });
    assert.strictEqual(mismatch.status, 409);
  });

  await test('Orders: 5 concurrent COD orders against stock=2 allow exactly 2 and never oversell', async () => {
    const reqs = Array.from({ length: 5 }, () =>
      api('POST', '/api/orders/cod', {
        token: userToken,
        body: {
          items: [{ productId: String(limitedProd._id), quantity: 1 }],
          customer: baseCustomer,
          address: baseAddress,
        },
      }),
    );
    const results = await Promise.all(reqs);
    const okCount = results.filter((r) => r.status === 201).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    assert.strictEqual(okCount, 2, `Expected 2 successes, got ${okCount}`);
    assert.strictEqual(conflictCount, 3, `Expected 3 conflicts, got ${conflictCount}`);

    const p = await ProductModel.findById(limitedProd._id).lean();
    assert.strictEqual(p.stock, 0);
    assert.strictEqual(p.management.inventory.stockQuantity, 0);
  });

  await test('Orders: concurrent customer cancellations restore stock EXACTLY ONCE', async () => {
    const before = (await ProductModel.findById(activeProd._id).lean()).stock;
    assert.strictEqual(before, 8);

    const [c1, c2] = await Promise.all([
      api('POST', `/api/orders/${createdOrderId}/cancel`, { token: userToken }),
      api('POST', `/api/orders/${createdOrderId}/cancel`, { token: userToken }),
    ]);
    assert.strictEqual(c1.status, 200);
    assert.strictEqual(c2.status, 200);

    const after = await ProductModel.findById(activeProd._id).lean();
    assert.strictEqual(after.stock, 10, `Expected stock 10 (restored once), got ${after.stock}`);
    assert.strictEqual(after.management.inventory.stockQuantity, 10);
  });

  await test('Orders: admin cancellation restores stock once and is idempotent', async () => {
    const o = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        items: [{ productId: String(activeProd._id), quantity: 3 }],
        customer: baseCustomer,
        address: baseAddress,
      },
    });
    assert.strictEqual(o.status, 201);
    assert.strictEqual((await ProductModel.findById(activeProd._id).lean()).stock, 7);

    const admCancel = await api('PUT', `/api/orders/${o.json.id}/status`, {
      token: adminToken,
      body: { status: 'cancelled' },
    });
    assert.strictEqual(admCancel.status, 200);
    assert.strictEqual((await ProductModel.findById(activeProd._id).lean()).stock, 10);
  });

  await test('Orders: cancelling order without stockAdjustedAt does NOT inflate stock', async () => {
    const fakeOrder = await mongoose.connection.db.collection('orders').insertOne({
      user: new mongoose.Types.ObjectId(userId),
      orderNumber: 'ORD-NOSTOCK-1',
      status: 'new',
      items: [{ productId: String(activeProd._id), quantity: 5 }],
      customer: baseCustomer,
      address: baseAddress,
    });
    const r = await api('POST', `/api/orders/${fakeOrder.insertedId}/cancel`, { token: userToken });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await ProductModel.findById(activeProd._id).lean()).stock, 10);
  });

  await test('Orders: unauthorized user cannot access or cancel another user order', async () => {
    const otherUser = await UserModel.create({
      firstName: 'Other',
      lastName: 'User',
      email: 'other@glowshop.online',
      password: 'password123',
      active: true,
    });
    const otherToken = otherUser.generateToken();
    const r = await api('POST', `/api/orders/${createdOrderId}/cancel`, { token: otherToken });
    assert.strictEqual(r.status, 404);
  });

  // ==================== ORDER LIFECYCLE / NOTIFICATION DEEP-LINK TESTS ====================
  await test('Orders/my: returns address, customerPhone, payment & shipment fields for own orders', async () => {
    const r = await api('GET', '/api/orders/my', { token: userToken });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const rows = Array.isArray(r.json.data) ? r.json.data : [];
    assert.ok(rows.length > 0, 'expected at least one order');
    const row = rows.find((o) => o.id === createdOrderId) || rows[0];
    assert.strictEqual(row.paymentMethod, 'cod');
    assert.ok(row.address && typeof row.address === 'object', 'address missing');
    assert.strictEqual(row.address.postalCode, '400001');
    assert.strictEqual(row.customerPhone, '9876543210');
    assert.ok('subtotal' in row && 'tax' in row);
    assert.ok('shipment' in row, 'shipment field missing');
    assert.ok(Array.isArray(row.itemsDetail));
  });

  await test('Orders/my: other user cannot list this user\'s orders', async () => {
    const otherUser = await UserModel.create({
      firstName: 'Nosy',
      lastName: 'User',
      email: 'nosy@glowshop.online',
      password: 'password123',
      active: true,
    });
    const otherToken = otherUser.generateToken();
    const r = await api('GET', '/api/orders/my', { token: otherToken });
    assert.strictEqual(r.status, 200);
    const ids = (r.json.data || []).map((o) => String(o.id));
    assert.ok(!ids.includes(createdOrderId), 'order leaked to another user');
  });

  await test('Notifications: order:placed creates notification with order deep-link metadata', async () => {
    // domainEvents.emit is fire-and-forget — poll briefly for the doc.
    let notif = null;
    for (let i = 0; i < 40 && !notif; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      notif = await NotificationModel.findOne({
        userId: new mongoose.Types.ObjectId(userId),
        type: 'order_placed',
        'metadata.orderId': createdOrderId,
      });
      if (!notif) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(notif, 'order_placed notification was not created');
    assert.strictEqual(String(notif.metadata?.orderId || ''), createdOrderId);
    assert.ok(String(notif.metadata?.orderNumber || '').startsWith('ORD-'));
    assert.strictEqual(notif.metadata?.path, `/order-tracking?id=${createdOrderId}`);

    const r = await api('GET', '/api/notifications', { token: userToken });
    assert.strictEqual(r.status, 200);
    const item = (r.json.data || []).find((n) => String(n.id) === String(notif._id));
    assert.ok(item, 'notification missing from GET /api/notifications');
    assert.strictEqual(String(item.metadata?.orderId || ''), createdOrderId);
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
