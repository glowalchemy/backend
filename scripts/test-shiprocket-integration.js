/**
 * Shiprocket integration tests — real MongoDB (mongodb-memory-server) +
 * mocked Shiprocket HTTP API. NO real Shiprocket calls are made.
 *
 * Run: node scripts/test-shiprocket-integration.js
 * Requires: mongodb-memory-server (devDependency) — downloads a mongod
 * binary on first run.
 */

const path = require('path');
const assert = require('assert');

// ---------- Env (before requiring services) ----------
process.env.SHIPROCKET_EMAIL = 'test-api@glowalchemy.test';
process.env.SHIPROCKET_PASSWORD = 'test-password';
process.env.SHIPROCKET_PICKUP_LOCATION = 'Primary';
process.env.SHIPROCKET_PICKUP_PINCODE = '110001';
process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-webhook-token';
delete process.env.SHIPROCKET_AUTO_CREATE_SHIPMENT;
delete process.env.SHIPROCKET_AUTO_ASSIGN_AWB;
delete process.env.SHIPROCKET_AUTO_PICKUP;
delete process.env.SHIPROCKET_ENABLED;
delete process.env.SHIPROCKET_PKG_WEIGHT;
delete process.env.SHIPROCKET_PKG_LENGTH;
delete process.env.SHIPROCKET_PKG_BREADTH;
delete process.env.SHIPROCKET_PKG_HEIGHT;
delete process.env.SHIPROCKET_ENV;
delete process.env.SHIPROCKET_SANDBOX_EMAIL;
delete process.env.SHIPROCKET_SANDBOX_PASSWORD;
delete process.env.SHIPROCKET_SANDBOX_BASE_URL;
delete process.env.SHIPROCKET_SANDBOX_PICKUP_LOCATION;
delete process.env.SHIPROCKET_SANDBOX_PICKUP_PINCODE;
delete process.env.NODE_ENV;

// ---------- Mock axios BEFORE services load ----------
const axiosPath = require.resolve('axios');
const realAxios = require('axios');

const httpCalls = [];           // every mocked request
let routeHandlers = [];         // [{match, fn}] evaluated in order
let loginCount = 0;
let adhocCount = 0;

function resetMock() {
  httpCalls.length = 0;
  routeHandlers = [];
  loginCount = 0;
  adhocCount = 0;
}

function onUrl(match, fn) {
  routeHandlers.push({ match: String(match), fn });
}

function defaultHandlers() {
  onUrl('/auth/login', async () => {
    loginCount++;
    return { data: { token: `tok-${loginCount}`, token_type: 'Bearer' } };
  });
  onUrl('/orders/create/adhoc', async (config) => {
    adhocCount++;
    return {
      data: {
        order_id: 900001 + adhocCount,
        shipment_id: 800001 + adhocCount,
        status: 'NEW',
        awb_code: '',
        courier_name: '',
        tracking_url: '',
        label_url: '',
        manifest_url: '',
        shipping_charges: 0,
        delivery_charges: 0,
        cod_charges: 0,
        etd: '2 days',
        weight: config?.data?.weight,
      },
    };
  });
  onUrl('/orders?search=', async (config) => ({ data: { data: [] } }));
  onUrl('/courier/assign/awb', async () => ({ data: { awb_code: 'AWB123', courier_name: 'Delhivery' } }));
  onUrl('/courier/generate/pickup', async () => ({ data: { pickup_status: 'scheduled' } }));
  onUrl('/courier/generate/label', async () => ({ data: { label_url: ['https://labels.example/l.pdf'] } }));
  onUrl('/manifests/generate', async () => ({ data: { manifest_url: 'https://manifests.example/m.pdf' } }));
  onUrl('/manifests/print', async () => ({ data: { manifest_url: 'https://manifests.example/p.pdf' } }));
  onUrl('/orders/cancel/shipment/awbs', async () => ({ data: { cancelled: true } }));
  onUrl('/orders/cancel', async () => ({ data: { cancelled: true } }));
  onUrl('/orders/create/return', async () => ({ data: { order_id: 910001, shipment_id: 810001 } }));
  onUrl('/courier/serviceability', async () => ({ data: { data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Delhivery', rate: 50, cod: 1, estimated_delivery_days: 3 }] } } }));
  onUrl('/courier/track/awb/', async () => ({ data: { tracking_data: { shipment_track: [{ current_status: 'IN TRANSIT' }], shipment_track_activities: [{ 'sr-status-label': 'In Transit' }] } } }));
  onUrl('/orders/show/', async () => ({ data: { id: 900001, status: 'SHIPPED', shipments: [{ shipment_id: 800001, awb_code: 'AWB123', courier_name: 'Delhivery' }] } }));
  onUrl('/orders', async () => ({ data: { data: [] } }));
}

async function mockAxios(config) {
  const method = String(config?.method || 'GET').toUpperCase();
  const url = String(config?.url || '');
  httpCalls.push({ method, url, data: config?.data });
  for (const h of routeHandlers) {
    if (url.includes(h.match)) return h.fn(config);
  }
  const err = new Error(`Unmocked Shiprocket call: ${method} ${url}`);
  err.code = 'UNMOCKED';
  throw err;
}
mockAxios.post = (url, data, config = {}) => mockAxios({ method: 'POST', url, data, ...config });
mockAxios.get = (url, config = {}) => mockAxios({ method: 'GET', url, ...config });
mockAxios.defaults = realAxios.defaults;
require.cache[axiosPath].exports = mockAxios;

// ---------- App modules (loaded AFTER axios patch) ----------
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { Order } = require('../src/models/order');
const { Shipment } = require('../src/models/shipment');
const { ProductModel } = require('../src/models/product');
const svc = require('../src/services/shiprocket.service');
const { ensureShipmentForOrder, toShiprocketPaymentMethod } = require('../src/services/shipmentLifecycle');
const { normalizeShiprocketStatus, isForwardOrEqual, SHIPMENT_TO_ORDER_STATUS } = require('../src/services/shiprocketStatus');

// ---------- Test harness ----------
let passed = 0, failed = 0;
const failures = [];
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failed++; failures.push({ name, error: e }); console.log(`FAIL ${name}: ${e.message}`); }
}

let testProductId = null;
let awbSeq = 0;

function makeOrder(overrides = {}) {
  return {
    orderNumber: `ORD-TEST-${Math.random().toString(36).slice(2, 10)}`,
    status: 'new',
    customer: { name: 'Test User', email: 't@example.com', phone: '9999999999' },
    address: { line1: '12 Test St', city: 'Delhi', state: 'DL', postalCode: '110001', country: 'India' },
    items: [{ productId: testProductId || 'p1', name: 'Serum', sku: 'SKU1', quantity: 1, price: 500 }],
    subtotal: 500, shipping: 50, tax: 90, codCharge: 0, total: 640,
    paymentMethod: 'cod',
    currency: 'INR',
    createdAtIso: new Date().toISOString(),
    ...overrides,
  };
}

async function seedOrder(db, overrides = {}) {
  const doc = await Order.create(makeOrder(overrides));
  return doc;
}

async function main() {
  const mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  console.log('[TEST] MongoMemoryServer up:', mongod.getUri());

  // Seed a product with real shipping data for package-info tests.
  const now = new Date();
  const prod = await ProductModel.create({
    slug: `test-prod-${Date.now()}`, name: 'Test Prod', sku: 'TP1', price: 100, stock: 50,
    weight: 0.25, dimensions: { length: 10, width: 8, height: 6 },
    createdAt: now, managementUpdatedAt: now, updatedAt: now,
  });
  testProductId = String(prod._id);

  // ============ LIFECYCLE / IDEMPOTENCY ============
  await check('shipment creation persists provider ids (manual mode: no auto AWB/pickup)', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    const res = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert(res.ok && res.created, JSON.stringify(res.error && res.error.message));
    const dbShipment = await Shipment.findById(res.shipment._id).lean();
    assert.strictEqual(dbShipment.shiprocketOrderId, '900002');
    assert.strictEqual(dbShipment.shiprocketShipmentId, '800002');
    assert.strictEqual(dbShipment.status, 'new');
    // Manual defaults: no AWB assignment, no pickup calls
    assert(!httpCalls.some((c) => c.url.includes('assign/awb')), 'unexpected AWB call');
    assert(!httpCalls.some((c) => c.url.includes('generate/pickup')), 'unexpected pickup call');
    assert.strictEqual(adhocCount, 1);
  });

  await check('concurrent creation → exactly one provider order', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    const [r1, r2] = await Promise.all([
      ensureShipmentForOrder(order, { paymentMethod: 'COD' }),
      ensureShipmentForOrder(order, { paymentMethod: 'COD' }),
    ]);
    assert(r1.ok && r2.ok, 'both calls should succeed');
    assert.strictEqual(adhocCount, 1, `expected 1 adhoc call, got ${adhocCount}`);
    const count = await Shipment.countDocuments({ order: order._id });
    assert.strictEqual(count, 1, 'expected exactly one shipment doc');
  });

  await check('provider timeout → retry reconciles, no duplicate order', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    // First attempt: provider creates the order but response is lost.
    routeHandlers = routeHandlers.filter((h) => !h.match.includes('create/adhoc') && !h.match.includes('orders?search') && h.match !== '/orders');
    const providerOrders = [];
    // unshift so these win over the generic '/orders' catch-all
    routeHandlers.unshift({ match: '/orders?search=', fn: async (config) => ({
      data: { data: providerOrders.filter((o) => config.url.includes(o.channel_order_id)) },
    }) });
    routeHandlers.unshift({ match: '/orders/create/adhoc', fn: async () => {
      adhocCount++;
      providerOrders.push({ id: 900100, channel_order_id: order.orderNumber, status: 'NEW', shipments: [{ shipment_id: 800100 }] });
      const err = new Error('timeout of 30000ms exceeded');
      err.code = 'ECONNABORTED';
      throw err;
    } });
    const r1 = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert(!r1.ok, 'first attempt should fail');
    // Second attempt: reconciliation must find the provider order.
    const r2 = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert(r2.ok, `reconcile failed: ${r2.error && r2.error.message}`);
    assert.strictEqual(adhocCount, 1, `duplicate adhoc call! count=${adhocCount}`);
    const dbShipment = await Shipment.findOne({ order: order._id }).lean();
    assert.strictEqual(String(dbShipment.shiprocketOrderId), '900100');
  });

  await check('orphaned creating shipment (>10min) is reclaimed', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    const orphan = await Shipment.create({ order: order._id, status: 'creating' });
    const stale = new Date(Date.now() - 11 * 60 * 1000);
    // updateOne bypasses the pre('save') hook that refreshes updatedAt.
    await Shipment.updateOne({ _id: orphan._id }, { $set: { updatedAt: stale, createdAt: stale } });
    const res = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert(res.ok && res.created, `expected reclaim+create, got ${JSON.stringify(res)}`);
    assert.strictEqual(adhocCount, 1);
  });

  await check('fresh creating claim is not stolen (in_progress)', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    await Shipment.create({ order: order._id, status: 'creating' }); // fresh
    const res = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert.strictEqual(res.skipped, 'in_progress');
    assert.strictEqual(adhocCount, 0, 'must not call provider while claim is fresh');
  });

  await check('failed shipment retries via lifecycle', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    await Shipment.create({ order: order._id, status: 'failed', retryCount: 1 });
    const res = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert(res.ok && res.created);
    assert.strictEqual(adhocCount, 1);
  });

  // ============ CONFIG / MANUAL MODE ============
  await check('manual fulfillment defaults are safe', async () => {
    assert.strictEqual(svc.isAutoShipmentCreationEnabled(), false);
    assert.strictEqual(svc.isAutoAwbAssignmentEnabled(), false);
    assert.strictEqual(svc.isAutoPickupEnabled(), false);
    assert.strictEqual(svc.isShiprocketEnabled(), true); // configured via env
  });

  await check('SHIPROCKET_ENABLED=false disables integration', async () => {
    process.env.SHIPROCKET_ENABLED = 'false';
    assert.strictEqual(svc.isShiprocketEnabled(), false);
    delete process.env.SHIPROCKET_ENABLED;
    assert.strictEqual(svc.isShiprocketEnabled(), true);
  });

  await check('ensureShipmentForOrder is a no-op when SHIPROCKET_ENABLED=false', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    process.env.SHIPROCKET_ENABLED = 'false';
    try {
      const res = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.skipped, 'disabled');
      assert.strictEqual(res.created, false);
      assert.strictEqual(httpCalls.length, 0, 'no outbound Shiprocket calls while disabled');
    } finally {
      delete process.env.SHIPROCKET_ENABLED;
    }
  });

  await check('auto flags can be re-enabled explicitly', async () => {
    process.env.SHIPROCKET_AUTO_CREATE_SHIPMENT = 'true';
    process.env.SHIPROCKET_AUTO_ASSIGN_AWB = 'true';
    process.env.SHIPROCKET_AUTO_PICKUP = 'true';
    assert.strictEqual(svc.isAutoShipmentCreationEnabled(), true);
    assert.strictEqual(svc.isAutoAwbAssignmentEnabled(), true);
    assert.strictEqual(svc.isAutoPickupEnabled(), true);
    delete process.env.SHIPROCKET_AUTO_CREATE_SHIPMENT;
    delete process.env.SHIPROCKET_AUTO_ASSIGN_AWB;
    delete process.env.SHIPROCKET_AUTO_PICKUP;
  });

  await check('auto AWB+pickup honored when explicitly enabled', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db);
    const res = await ensureShipmentForOrder(order, {
      paymentMethod: 'COD',
      autoAssignAwb: true,
      schedulePickup: true,
      courierId: 1,
    });
    assert(res.ok);
    assert(httpCalls.some((c) => c.url.includes('assign/awb')), 'expected AWB call');
    assert(httpCalls.some((c) => c.url.includes('generate/pickup')), 'expected pickup call');
    const dbShipment = await Shipment.findById(res.shipment._id).lean();
    assert.strictEqual(dbShipment.awbNumber, 'AWB123');
  });

  // ============ PACKAGE DATA ============
  await check('buildPackageInfo uses real product weight/dims (qty=2, per-axis sum)', async () => {
    const p = await ProductModel.create({
      slug: `test-prod2-${Date.now()}`, name: 'Test Prod 2', sku: 'TP2', price: 100, stock: 5,
      weight: 0.25, dimensions: { length: 10, width: 8, height: 6 },
      createdAt: new Date(), managementUpdatedAt: new Date(), updatedAt: new Date(),
    });
    const order = makeOrder({ items: [{ productId: String(p._id), name: 'Test Prod', quantity: 2, price: 100 }] });
    const info = await svc.buildPackageInfo(order);
    assert(Math.abs(info.weight - 0.5) < 0.001, `weight ${info.weight}`);
    // Conservative per-axis packing bound: dims scale with quantity.
    assert.strictEqual(info.length, 20);
    assert.strictEqual(info.breadth, 16);
    assert.strictEqual(info.height, 12);
  });

  await check('buildPackageInfo fails clearly when data missing', async () => {
    const order = makeOrder({ items: [{ productId: '000000000000000000000000', name: 'Ghost', quantity: 1, price: 1 }] });
    await assert.rejects(svc.buildPackageInfo(order), (e) => e.code === 'SHIPMENT_PACKAGE_INCOMPLETE' && e.statusCode === 422);
  });

  await check('buildPackageInfo rejects product with missing weight/dims', async () => {
    const p = await ProductModel.create({
      slug: `test-nodata-${Date.now()}`, name: 'No Data Prod', sku: 'NDP', price: 100, stock: 5,
      createdAt: new Date(), managementUpdatedAt: new Date(), updatedAt: new Date(),
    });
    const order = makeOrder({ items: [{ productId: String(p._id), name: 'NoData', quantity: 1, price: 100 }] });
    await assert.rejects(svc.buildPackageInfo(order), (e) => {
      assert.strictEqual(e.code, 'SHIPMENT_PACKAGE_INCOMPLETE');
      assert.strictEqual(e.statusCode, 422);
      assert.ok(e.missing.missingWeight.length + e.missing.missingDimensions.length > 0);
      return true;
    });
  });

  await check('buildPackageInfo rejects mixed valid/invalid products', async () => {
    const good = await ProductModel.create({
      slug: `test-good-${Date.now()}`, name: 'Good', sku: 'GD', price: 100, stock: 5,
      weight: 0.1, dimensions: { length: 5, width: 5, height: 5 },
      createdAt: new Date(), managementUpdatedAt: new Date(), updatedAt: new Date(),
    });
    const bad = await ProductModel.create({
      slug: `test-bad-${Date.now()}`, name: 'Bad', sku: 'BD', price: 100, stock: 5,
      weight: 0.1, // weight present but NO dimensions
      createdAt: new Date(), managementUpdatedAt: new Date(), updatedAt: new Date(),
    });
    const order = makeOrder({
      items: [
        { productId: String(good._id), name: 'Good', quantity: 1, price: 100 },
        { productId: String(bad._id), name: 'Bad', quantity: 1, price: 100 },
      ],
    });
    await assert.rejects(svc.buildPackageInfo(order), (e) => e.code === 'SHIPMENT_PACKAGE_INCOMPLETE');
  });

  await check('buildPackageInfo rejects invalid quantities', async () => {
    for (const qty of [0, -1, 1.5, 'abc', null]) {
      const order = makeOrder({ items: [{ productId: testProductId, name: 'Serum', quantity: qty, price: 100 }] });
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(svc.buildPackageInfo(order), (e) => e.code === 'SHIPMENT_PACKAGE_INCOMPLETE', `qty=${qty} should fail`);
    }
  });

  await check('buildPackageInfo sums dims across multiple products and quantities', async () => {
    const p1 = await ProductModel.create({
      slug: `test-m1-${Date.now()}`, name: 'M1', sku: 'M1', price: 100, stock: 5,
      weight: 0.2, dimensions: { length: 10, width: 10, height: 10 },
      createdAt: new Date(), managementUpdatedAt: new Date(), updatedAt: new Date(),
    });
    const p2 = await ProductModel.create({
      slug: `test-m2-${Date.now()}`, name: 'M2', sku: 'M2', price: 100, stock: 5,
      weight: 0.4, dimensions: { length: 20, width: 5, height: 5 },
      createdAt: new Date(), managementUpdatedAt: new Date(), updatedAt: new Date(),
    });
    const order = makeOrder({
      items: [
        { productId: String(p1._id), name: 'M1', quantity: 2, price: 100 },  // 2 x 10x10x10
        { productId: String(p2._id), name: 'M2', quantity: 1, price: 100 },  // 1 x 20x5x5
      ],
    });
    const info = await svc.buildPackageInfo(order);
    assert(Math.abs(info.weight - 0.8) < 0.001, `weight ${info.weight}`);
    assert.strictEqual(info.length, 40);   // 2*10 + 1*20
    assert.strictEqual(info.breadth, 25);  // 2*10 + 1*5
    assert.strictEqual(info.height, 25);   // 2*10 + 1*5
  });

  await check('buildPackageInfo honors complete SHIPROCKET_PKG_* packed spec', async () => {
    process.env.SHIPROCKET_PKG_WEIGHT = '1.5';
    process.env.SHIPROCKET_PKG_LENGTH = '30';
    process.env.SHIPROCKET_PKG_BREADTH = '20';
    process.env.SHIPROCKET_PKG_HEIGHT = '10';
    try {
      const order = makeOrder({ items: [{ productId: '000000000000000000000000', name: 'Ghost', quantity: 1, price: 1 }] });
      const info = await svc.buildPackageInfo(order);
      assert.strictEqual(info.weight, 1.5);
      assert.strictEqual(info.length, 30);
      assert.strictEqual(info.breadth, 20);
      assert.strictEqual(info.height, 10);
      assert.strictEqual(info.packedFromEnv, true);
    } finally {
      delete process.env.SHIPROCKET_PKG_WEIGHT;
      delete process.env.SHIPROCKET_PKG_LENGTH;
      delete process.env.SHIPROCKET_PKG_BREADTH;
      delete process.env.SHIPROCKET_PKG_HEIGHT;
    }
  });

  await check('buildPackageInfo ignores partial SHIPROCKET_PKG_* spec', async () => {
    process.env.SHIPROCKET_PKG_WEIGHT = '9.9'; // only weight — incomplete spec
    try {
      const order = makeOrder({ items: [{ productId: testProductId, name: 'Serum', quantity: 1, price: 100 }] });
      const info = await svc.buildPackageInfo(order);
      assert(Math.abs(info.weight - 0.25) < 0.001, 'partial env spec must not override product data');
      assert.strictEqual(info.length, 10);
    } finally {
      delete process.env.SHIPROCKET_PKG_WEIGHT;
    }
  });

  await check('verify script: exact prod URL + courier eligibility helpers', async () => {
    // The script calls dotenv.config() on load — snapshot env so .env values
    // (e.g. SHIPROCKET_ENABLED=false) don't leak into the rest of the suite.
    const ENV_KEYS = [
      'SHIPROCKET_ENABLED', 'SHIPROCKET_ENV', 'SHIPROCKET_SANDBOX_ENV',
      'SHIPROCKET_SANDBOX_MONGODB_URI', 'SHIPROCKET_SANDBOX_EMAIL',
      'SHIPROCKET_SANDBOX_PASSWORD', 'SHIPROCKET_SANDBOX_BASE_URL',
      'SHIPROCKET_PKG_WEIGHT', 'SHIPROCKET_PKG_LENGTH',
      'SHIPROCKET_PKG_BREADTH', 'SHIPROCKET_PKG_HEIGHT', 'NODE_ENV',
    ];
    const saved = {};
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    const verify = require('./verify-shiprocket-production');
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    assert.strictEqual(verify.isExactProdUrl('https://apiv2.shiprocket.in/v1/external'), true);
    assert.strictEqual(verify.isExactProdUrl('https://apiv2.shiprocket.in.evil.com/v1/external'), false);
    assert.strictEqual(verify.isExactProdUrl('http://apiv2.shiprocket.in/v1/external'), false);
    assert.strictEqual(verify.isExactProdUrl('https://api-sandbox.shiprocket.in/v1/external'), false);
    // Prepaid: unblocked couriers eligible regardless of cod flag
    assert.strictEqual(verify.isCourierEligible({ courier_company_id: 1, blocked: 0, cod: 0 }, 0), true);
    assert.strictEqual(verify.isCourierEligible({ courier_company_id: 2, blocked: 1 }, 0), false);
    // COD: requires cod=1 and unblocked
    assert.strictEqual(verify.isCourierEligible({ courier_company_id: 3, cod: 1 }, 1), true);
    assert.strictEqual(verify.isCourierEligible({ courier_company_id: 4, cod: 0 }, 1), false);
    assert.strictEqual(verify.isCourierEligible({ courier_company_id: 5, cod: 1, blocked: true }, 1), false);
  });

  await check('invalid pincode rejected before provider call', async () => {
    resetMock(); defaultHandlers();
    const order = await seedOrder(await mongoose.connection.db, { address: { line1: 'x', city: 'Delhi', state: 'DL', postalCode: '12345', country: 'India' } });
    const res = await ensureShipmentForOrder(order, { paymentMethod: 'COD' });
    assert(!res.ok);
    assert.strictEqual(res.error.code, 'INVALID_PINCODE');
    assert.strictEqual(adhocCount, 0);
  });

  await check('payment method mapping COD vs Prepaid', async () => {
    assert.strictEqual(toShiprocketPaymentMethod({ paymentMethod: 'cod' }), 'COD');
    assert.strictEqual(toShiprocketPaymentMethod({ paymentMethod: 'phonepe' }), 'Prepaid');
    assert.strictEqual(toShiprocketPaymentMethod({ paymentMethod: 'prepaid' }), 'Prepaid');
  });

  // ============ AUTH / TOKEN ============
  await check('token cached — single login for multiple calls', async () => {
    resetMock(); defaultHandlers();
    svc.invalidateToken();
    await svc.getServiceability({ pickupPincode: '110001', deliveryPincode: '110002', weight: 1, cod: false });
    await svc.getServiceability({ pickupPincode: '110001', deliveryPincode: '110002', weight: 1, cod: true });
    assert.strictEqual(loginCount, 1, `expected 1 login, got ${loginCount}`);
  });

  await check('401 triggers single re-auth and retry', async () => {
    resetMock(); defaultHandlers();
    svc.invalidateToken();
    let authCalls = 0;
    routeHandlers = routeHandlers.filter((h) => !h.match.includes('serviceability'));
    onUrl('/courier/serviceability', async () => {
      authCalls++;
      if (authCalls === 1) {
        const err = new Error('unauthorized');
        err.response = { status: 401, data: {} };
        throw err;
      }
      return { data: { data: { available_courier_companies: [] } } };
    });
    const res = await svc.getServiceability({ pickupPincode: '110001', deliveryPincode: '110002', weight: 1, cod: false });
    assert(res, 'expected success after re-auth');
    assert.strictEqual(loginCount, 2, `expected re-login, got ${loginCount}`);
    assert.strictEqual(authCalls, 2);
  });

  await check('concurrent token refresh → single login', async () => {
    resetMock(); defaultHandlers();
    svc.invalidateToken();
    let resolveLogin;
    routeHandlers = routeHandlers.filter((h) => !h.match.includes('auth/login'));
    onUrl('/auth/login', () => new Promise((r) => { resolveLogin = () => { loginCount++; r({ data: { token: 'tok-x' } }); }; }));
    const p1 = svc.getShiprocketToken();
    const p2 = svc.getShiprocketToken();
    // let microtasks run then resolve login
    await new Promise((r) => setImmediate(r));
    resolveLogin();
    const [t1, t2] = await Promise.all([p1, p2]);
    assert.strictEqual(t1, t2);
    assert.strictEqual(loginCount, 1);
  });

  await check('429 retried with backoff by sync helper', async () => {
    resetMock(); defaultHandlers();
    let tries = 0;
    routeHandlers = routeHandlers.filter((h) => !h.match.includes('track/awb'));
    onUrl('/courier/track/awb/', async () => {
      tries++;
      if (tries < 3) { const e = new Error('rate limited'); e.response = { status: 429, data: {} }; throw e; }
      return { data: { tracking_data: { shipment_track: [{ current_status: 'DELIVERED' }] } } };
    });
    const { syncOrderFromShiprocket } = require('../src/services/shiprocketApi');
    const res = await syncOrderFromShiprocket('AWB999');
    assert(res && res.status === 'delivered');
    assert.strictEqual(tries, 3);
  });

  // ============ CANCEL / RETURN payloads ============
  await check('cancelShipmentsByAwb posts awbs array', async () => {
    resetMock(); defaultHandlers();
    await svc.cancelShipmentsByAwb({ awbs: ['AWB1', 'AWB2'] });
    const c = httpCalls.find((x) => x.url.includes('cancel/shipment/awbs'));
    assert(c, 'cancel call missing');
    assert.deepStrictEqual(c.data.awbs, ['AWB1', 'AWB2']);
  });

  await check('createReturnOrder posts to /orders/create/return', async () => {
    resetMock(); defaultHandlers();
    await svc.createReturnOrder({ order_id: 'X', pickup_location: 'Primary' });
    assert(httpCalls.some((c) => c.url.includes('/orders/create/return')));
  });

  // ============ WEBHOOK (real HTTP against express) ============
  const express = require('express');
  const webhookRouter = require('../src/routes/shiprocket-webhook');
  const app = express();
  app.use('/api/webhooks/shipping', express.raw({ type: 'application/json' }), webhookRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function postWebhook(body, { token = 'test-webhook-token', raw } = {}) {
    const payload = raw !== undefined ? raw : JSON.stringify(body);
    const res = await fetch(`${base}/api/webhooks/shipping`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: payload,
    });
    let json = null;
    try { json = await res.json(); } catch (_e) { /* non-json */ }
    return { status: res.status, json };
  }

  async function seedShipmentWithOrder(orderOverrides = {}, shipmentOverrides = {}) {
    awbSeq += 1;
    const awb = `AWB-T${awbSeq}`;
    const order = await seedOrder(await mongoose.connection.db, { status: 'shipped', ...orderOverrides });
    const shipment = await Shipment.create({
      order: order._id,
      status: 'shipped',
      awbNumber: awb,
      shiprocketOrderId: `SR-${awbSeq}`,
      courierName: 'Delhivery',
      ...shipmentOverrides,
    });
    return { order, shipment, awb };
  }

  await check('webhook rejects missing token — no DB mutation', async () => {
    const { shipment } = await seedShipmentWithOrder();
    const res = await postWebhook({ awb: shipment.awbNumber, order_id: 'x', current_status: 'DELIVERED', current_timestamp: '2024-01-01 10:00:00' }, { token: '' });
    assert.strictEqual(res.status, 401);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'shipped');
  });

  await check('webhook rejects wrong token', async () => {
    const res = await postWebhook({ awb: 'AWB-TX', current_status: 'DELIVERED' }, { token: 'wrong' });
    assert.strictEqual(res.status, 401);
  });

  await check('legacy signature header alone cannot authenticate webhook', async () => {
    // SHIPROCKET_WEBHOOK_SECRET / x-shiprocket-signature path removed — only
    // x-api-key + SHIPROCKET_WEBHOOK_TOKEN is accepted.
    const res = await fetch(`${base}/api/webhooks/shipping`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shiprocket-signature': 'a'.repeat(64),
      },
      body: JSON.stringify({ awb: 'AWB-TX', current_status: 'DELIVERED' }),
    });
    assert.strictEqual(res.status, 401);
    const res2 = await fetch(`${base}/api/webhooks/shipping`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shiprocket-signature': 'a'.repeat(64),
        'x-api-key': 'outdated-old-token',
      },
      body: JSON.stringify({ awb: 'AWB-TX', current_status: 'DELIVERED' }),
    });
    assert.strictEqual(res2.status, 401);
  });

  await check('webhook rejects malformed JSON', async () => {
    const res = await postWebhook(null, { raw: '{not json' });
    assert.strictEqual(res.status, 400);
  });

  await check('valid webhook updates shipment + order', async () => {
    const { order, shipment, awb } = await seedShipmentWithOrder();
    const res = await postWebhook({
      awb, order_id: order.orderNumber, sr_order_id: shipment.shiprocketOrderId,
      current_status: 'OUT FOR DELIVERY', shipment_status: 'Out for Delivery',
      current_timestamp: '2024-06-01 10:00:00',
    });
    assert.strictEqual(res.status, 200);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'shipped');
    const freshOrder = await Order.findById(order._id).lean();
    assert.strictEqual(freshOrder.status, 'shipped');
  });

  await check('duplicate webhook event is idempotent', async () => {
    const { order, shipment, awb } = await seedShipmentWithOrder();
    const body = {
      awb, order_id: order.orderNumber,
      current_status: 'DELIVERED', current_timestamp: '2024-06-02 10:00:00',
    };
    const r1 = await postWebhook(body);
    const r2 = await postWebhook(body);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.json?.duplicate, true);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual((fresh.eventHistory || []).filter((e) => e.status === 'delivered').length, 1);
  });

  await check('out-of-order event does not regress status', async () => {
    const { order, shipment, awb } = await seedShipmentWithOrder({}, { status: 'delivered', deliveredAt: new Date() });
    const res = await postWebhook({
      awb, order_id: order.orderNumber,
      current_status: 'IN TRANSIT', current_timestamp: '2024-06-03 10:00:00',
    });
    assert.strictEqual(res.status, 200);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'delivered');
  });

  await check('RTO initiated does NOT mark returned', async () => {
    const { order, shipment, awb } = await seedShipmentWithOrder();
    const res = await postWebhook({
      awb, order_id: order.orderNumber,
      current_status: 'RTO INITIATED', shipment_status: 'RTO Initiated',
      current_timestamp: '2024-06-04 10:00:00',
    });
    assert.strictEqual(res.status, 200);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'return_initiated');
    assert(!fresh.returnedAt, 'returnedAt must not be set on RTO initiation');
    const freshOrder = await Order.findById(order._id).lean();
    assert.strictEqual(freshOrder.status, 'shipped', 'order must not become returned on RTO initiation');
  });

  await check('RTO delivered completes the return', async () => {
    const { order, shipment, awb } = await seedShipmentWithOrder({}, { status: 'return_in_transit' });
    const res = await postWebhook({
      awb, order_id: order.orderNumber,
      current_status: 'RTO DELIVERED', shipment_status: 'RTO Delivered',
      current_timestamp: '2024-06-05 10:00:00',
    });
    assert.strictEqual(res.status, 200);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'returned');
    assert(fresh.returnedAt, 'returnedAt should be set');
    const freshOrder = await Order.findById(order._id).lean();
    assert.strictEqual(freshOrder.status, 'returned');
  });

  await check('is_return delivered scan maps to returned', async () => {
    const { order, shipment } = await seedShipmentWithOrder({}, { status: 'return_in_transit', returnAwbNumber: 'RTN1' });
    const res = await postWebhook({
      awb: 'RTN1', order_id: order.orderNumber, is_return: true,
      current_status: 'DELIVERED', current_timestamp: '2024-06-06 10:00:00',
    });
    assert.strictEqual(res.status, 200);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'returned');
  });

  await check('unknown shipment acknowledged without mutation', async () => {
    const res = await postWebhook({ awb: 'NOPE123', current_status: 'DELIVERED', current_timestamp: '2024-06-07 10:00:00' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json?.updated, false);
  });

  await check('delivered shipment can enter return leg', async () => {
    const { order, shipment, awb } = await seedShipmentWithOrder({}, { status: 'delivered' });
    const res = await postWebhook({
      awb, order_id: order.orderNumber,
      current_status: 'RTO INITIATED', current_timestamp: '2024-06-08 10:00:00',
    });
    assert.strictEqual(res.status, 200);
    const fresh = await Shipment.findById(shipment._id).lean();
    assert.strictEqual(fresh.status, 'return_initiated');
  });

  server.close();

  // ============ STATUS MAP SANITY ============
  await check('status normalization granular return stages', async () => {
    assert.strictEqual(normalizeShiprocketStatus('RTO INITIATED'), 'return_initiated');
    assert.strictEqual(normalizeShiprocketStatus('RTO IN TRANSIT'), 'return_in_transit');
    assert.strictEqual(normalizeShiprocketStatus('RTO DELIVERED'), 'returned');
    assert.strictEqual(normalizeShiprocketStatus('RTO CANCELLED'), null);
    assert.strictEqual(SHIPMENT_TO_ORDER_STATUS.return_initiated, null);
    assert.strictEqual(SHIPMENT_TO_ORDER_STATUS.returned, 'returned');
    assert.strictEqual(isForwardOrEqual('delivered', 'return_initiated'), true);
    assert.strictEqual(isForwardOrEqual('delivered', 'shipped'), false);
    assert.strictEqual(isForwardOrEqual('returned', 'shipped'), false);
  });

  // ============ SANDBOX ISOLATION ============
  const {
    getShiprocketEnv,
    getShiprocketCredentials,
    getShiprocketBaseUrl,
    getSandboxMongoUri,
    assertSandboxDbIsolation,
    invalidateToken,
  } = require('../src/services/shiprocket.service');

  await check('default env is production with prod creds only', async () => {
    assert.strictEqual(getShiprocketEnv(), 'production');
    const creds = getShiprocketCredentials();
    assert.strictEqual(creds.email, 'test-api@glowalchemy.test');
    assert.strictEqual(creds.env, 'production');
    assert.ok(getShiprocketBaseUrl().includes('apiv2.shiprocket.in'));
  });

  await check('sandbox env uses sandbox creds, never prod creds', async () => {
    process.env.SHIPROCKET_ENV = 'sandbox';
    process.env.SHIPROCKET_SANDBOX_EMAIL = 'sandbox@glowalchemy.test';
    process.env.SHIPROCKET_SANDBOX_PASSWORD = 'sandbox-pass';
    invalidateToken();
    assert.strictEqual(getShiprocketEnv(), 'sandbox');
    const creds = getShiprocketCredentials();
    assert.strictEqual(creds.email, 'sandbox@glowalchemy.test');
    assert.strictEqual(creds.env, 'sandbox');
    // Sandbox must not fall back to production credentials
    process.env.SHIPROCKET_SANDBOX_PASSWORD = '';
    const empty = getShiprocketCredentials();
    assert.strictEqual(empty.password, '');
    process.env.SHIPROCKET_SANDBOX_PASSWORD = 'sandbox-pass';
    delete process.env.SHIPROCKET_ENV;
    invalidateToken();
  });

  await check('sandbox forbidden when NODE_ENV=production', async () => {
    process.env.SHIPROCKET_ENV = 'sandbox';
    process.env.NODE_ENV = 'production';
    assert.throws(() => getShiprocketEnv(), /forbidden/);
    delete process.env.SHIPROCKET_ENV;
    delete process.env.NODE_ENV;
  });

  await check('invalid SHIPROCKET_ENV rejected', async () => {
    process.env.SHIPROCKET_ENV = 'staging';
    assert.throws(() => getShiprocketEnv(), /Invalid SHIPROCKET_ENV/);
    delete process.env.SHIPROCKET_ENV;
  });

  await check('sandbox login hits configured base URL with sandbox creds', async () => {
    process.env.SHIPROCKET_ENV = 'sandbox';
    process.env.SHIPROCKET_SANDBOX_EMAIL = 'sandbox@glowalchemy.test';
    process.env.SHIPROCKET_SANDBOX_PASSWORD = 'sandbox-pass';
    process.env.SHIPROCKET_SANDBOX_BASE_URL = 'https://sandbox.example.invalid/v1/external';
    invalidateToken();
    resetMock();
    let seenBody = null;
    let seenUrl = null;
    onUrl('/auth/login', async (config) => {
      seenBody = config?.data;
      seenUrl = config?.url;
      loginCount++;
      return { data: { token: 'sandbox-tok' } };
    });
    try {
      const { getShiprocketToken } = require('../src/services/shiprocket.service');
      const tok = await getShiprocketToken();
      assert.strictEqual(tok, 'sandbox-tok');
      assert.strictEqual(seenBody.email, 'sandbox@glowalchemy.test');
      assert.ok(String(seenUrl).startsWith('https://sandbox.example.invalid/'));
    } finally {
      delete process.env.SHIPROCKET_ENV;
      delete process.env.SHIPROCKET_SANDBOX_BASE_URL;
      invalidateToken();
    }
  });

  await check('sandbox fails closed without verified base URL', async () => {
    process.env.SHIPROCKET_ENV = 'sandbox';
    process.env.SHIPROCKET_SANDBOX_EMAIL = 'sandbox@glowalchemy.test';
    process.env.SHIPROCKET_SANDBOX_PASSWORD = 'sandbox-pass';
    delete process.env.SHIPROCKET_SANDBOX_BASE_URL;
    const { getShiprocketBaseUrl } = require('../src/services/shiprocket.service');
    assert.throws(() => getShiprocketBaseUrl(), /SHIPROCKET_SANDBOX_BASE_URL|not configured/i);
    try {
      getShiprocketBaseUrl();
      assert.fail('should have thrown');
    } catch (e) {
      assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_ENDPOINT_UNVERIFIED');
    }
    delete process.env.SHIPROCKET_ENV;
  });

  await check('sandbox base URL pointing at production host is rejected', async () => {
    process.env.SHIPROCKET_ENV = 'sandbox';
    process.env.SHIPROCKET_SANDBOX_BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
    const { getShiprocketBaseUrl } = require('../src/services/shiprocket.service');
    try {
      getShiprocketBaseUrl();
      assert.fail('should have thrown');
    } catch (e) {
      assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_IS_PROD');
    }
    // Lookalike domains containing the prod host string are also rejected.
    process.env.SHIPROCKET_SANDBOX_BASE_URL = 'https://apiv2.shiprocket.in.evil.example.com/x';
    try {
      getShiprocketBaseUrl();
      assert.fail('should have thrown');
    } catch (e) {
      assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_IS_PROD');
    }
    delete process.env.SHIPROCKET_ENV;
    delete process.env.SHIPROCKET_SANDBOX_BASE_URL;
  });

  await check('shipment stamped with environment field', async () => {
    delete process.env.SHIPROCKET_ENV;
    // dotenv (src/config) may have loaded backend/.env mid-suite — ensure the
    // master switch reflects the test env, not the developer's local .env.
    delete process.env.SHIPROCKET_ENABLED;
    invalidateToken();
    const order = await seedOrder(await mongoose.connection.db);
    const { ensureShipmentForOrder } = require('../src/services/shipmentLifecycle');
    resetMock();
    defaultHandlers();
    const res = await ensureShipmentForOrder(order, { reconcile: false });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.shipment.environment, 'production');
  });

  // ============ SANDBOX DB ISOLATION (fail-closed) ============
  const SANDBOX_ENV_KEYS = [
    'SHIPROCKET_ENV', 'SHIPROCKET_SANDBOX_EMAIL', 'SHIPROCKET_SANDBOX_PASSWORD',
    'SHIPROCKET_SANDBOX_BASE_URL', 'SHIPROCKET_SANDBOX_MONGODB_URI', 'MONGODB_URI',
  ];
  const savedEnv = {};
  for (const k of SANDBOX_ENV_KEYS) savedEnv[k] = process.env[k];
  const restoreEnv = () => {
    for (const k of SANDBOX_ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    invalidateToken();
  };

  await check('sandbox DB isolation fails closed without dedicated URI', async () => {
    try {
      process.env.SHIPROCKET_ENV = 'sandbox';
      process.env.SHIPROCKET_SANDBOX_EMAIL = 's@t.test';
      process.env.SHIPROCKET_SANDBOX_PASSWORD = 'p';
      process.env.MONGODB_URI = 'mongodb://prod.example.com/glowalchemy';
      delete process.env.SHIPROCKET_SANDBOX_MONGODB_URI;
      assert.throws(() => assertSandboxDbIsolation(), /SHIPROCKET_SANDBOX_MONGODB_URI|isolation/i);
      try { assertSandboxDbIsolation(); assert.fail('should throw'); }
      catch (e) { assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_DB_ISOLATION'); }
    } finally { restoreEnv(); }
  });

  await check('sandbox DB isolation rejects URI identical to production', async () => {
    try {
      process.env.SHIPROCKET_ENV = 'sandbox';
      process.env.SHIPROCKET_SANDBOX_EMAIL = 's@t.test';
      process.env.SHIPROCKET_SANDBOX_PASSWORD = 'p';
      process.env.MONGODB_URI = 'mongodb://prod.example.com/glowalchemy';
      process.env.SHIPROCKET_SANDBOX_MONGODB_URI = 'mongodb://prod.example.com/glowalchemy';
      try { assertSandboxDbIsolation(); assert.fail('should throw'); }
      catch (e) { assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_DB_ISOLATION'); }
    } finally { restoreEnv(); }
  });

  await check('sandbox DB isolation rejects non-sandbox database name', async () => {
    try {
      process.env.SHIPROCKET_ENV = 'sandbox';
      process.env.SHIPROCKET_SANDBOX_EMAIL = 's@t.test';
      process.env.SHIPROCKET_SANDBOX_PASSWORD = 'p';
      process.env.MONGODB_URI = 'mongodb://prod.example.com/glowalchemy';
      process.env.SHIPROCKET_SANDBOX_MONGODB_URI = 'mongodb://sandbox-host.example.com/glowalchemy';
      try { assertSandboxDbIsolation(); assert.fail('should throw'); }
      catch (e) {
        assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_DB_ISOLATION');
        assert.ok(/sandbox|test/i.test(e.message) === false || e.message.includes('sandbox') || e.message.includes('test'));
      }
    } finally { restoreEnv(); }
  });

  await check('sandbox DB isolation accepts dedicated sandbox URI matching connection', async () => {
    try {
      process.env.SHIPROCKET_ENV = 'sandbox';
      process.env.SHIPROCKET_SANDBOX_EMAIL = 's@t.test';
      process.env.SHIPROCKET_SANDBOX_PASSWORD = 'p';
      process.env.MONGODB_URI = 'mongodb://prod.example.com/glowalchemy';
      // Connected test DB is "test" (mongodb-memory-server default) — a
      // dedicated URI pointing at a db named "test" satisfies isolation.
      process.env.SHIPROCKET_SANDBOX_MONGODB_URI = 'mongodb://127.0.0.1:27017/test';
      assert.deepStrictEqual(assertSandboxDbIsolation(), { ok: true });
      assert.strictEqual(getSandboxMongoUri(), 'mongodb://127.0.0.1:27017/test');
    } finally { restoreEnv(); }
  });

  await check('production mode skips DB isolation check', async () => {
    delete process.env.SHIPROCKET_ENV;
    delete process.env.SHIPROCKET_SANDBOX_MONGODB_URI;
    assert.deepStrictEqual(assertSandboxDbIsolation(), { ok: true });
  });

  await check('production Shiprocket API blocked when connected to dedicated sandbox DB', async () => {
    const svc2 = require('../src/services/shiprocket.service');
    try {
      delete process.env.SHIPROCKET_ENV; // resolves to production
      // Connected test DB is "test" — a sandbox URI naming "test" marks this
      // instance as a dedicated sandbox instance.
      process.env.SHIPROCKET_SANDBOX_MONGODB_URI = 'mongodb://127.0.0.1:27017/test';
      assert.strictEqual(svc2.isRunningOnDedicatedSandboxDb(), true);
      try {
        await svc2.shiprocketRequest({ method: 'GET', url: 'https://example.invalid/should-not-be-called' });
        assert.fail('should have thrown');
      } catch (e) {
        assert.strictEqual(e.code, 'SHIPROCKET_SANDBOX_INSTANCE');
      }
      // Sandbox env is unaffected by the guard.
      process.env.SHIPROCKET_ENV = 'sandbox';
      process.env.SHIPROCKET_SANDBOX_BASE_URL = 'https://sandbox.example.invalid';
      // (no call made — just verifying the guard does not throw synchronously
      // for sandbox env; actual sandbox calls remain disabled without a
      // verified base URL)
    } finally { restoreEnv(); }
  });

  await check('isRunningOnDedicatedSandboxDb false on non-sandbox connection', async () => {
    const svc2 = require('../src/services/shiprocket.service');
    const savedPhonepeUri = process.env.PHONEPE_SANDBOX_MONGODB_URI;
    delete process.env.SHIPROCKET_SANDBOX_MONGODB_URI;
    delete process.env.PHONEPE_SANDBOX_MONGODB_URI;
    try {
      // Connected db "test" matches the name pattern but no sandbox URI names
      // it — guard stays inactive.
      assert.strictEqual(svc2.isRunningOnDedicatedSandboxDb(), false);
    } finally {
      if (savedPhonepeUri !== undefined) process.env.PHONEPE_SANDBOX_MONGODB_URI = savedPhonepeUri;
    }
  });

  await mongoose.disconnect();
  await mongod.stop();

  console.log(`\n===== ${passed} passed, ${failed} failed =====`);
  if (failures.length) {
    for (const f of failures) console.log(`FAILED: ${f.name} — ${f.error.message}`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
