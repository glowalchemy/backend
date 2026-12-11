/**
 * Isolated Order Lifecycle, Financial Breakdown & Mocked Shiprocket Tracking Tests
 *
 * Uses mongodb-memory-server ONLY — never touches production MongoDB.
 * Run: node scripts/test-order-lifecycle-and-tracking.js
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'isolated-test-jwt-secret-key-minimum-32-chars-long';
process.env.PHONEPE_ENABLED = 'false';
process.env.SHIPROCKET_ENABLED = 'false';
process.env.SHIPROCKET_AUTO_CREATE_SHIPMENT = 'false';
process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-shiprocket-webhook-secret';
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
const { Shipment } = require('../src/models/shipment');
const ordersRouter = require('../src/routes/simple-orders');
const cartRouter = require('../src/routes/cart');
const shiprocketWebhookRouter = require('../src/routes/shiprocket-webhook');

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

async function api(method, path, { body, token, headers: extra } = {}) {
  const headers = { ...(extra || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await resp.json(); } catch (_e) {}
  return { status: resp.status, json };
}

async function main() {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri('glowalchemy_lifecycle_test'));

  const app = express();
  app.use('/api/shiprocket/webhook', express.raw({ type: 'application/json' }), shiprocketWebhookRouter);
  app.use(express.json());
  app.use('/api/orders', ordersRouter);
  app.use('/api/cart', cartRouter);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  console.log('Running isolated order lifecycle & Shiprocket tracking tests...');

  const user = await UserModel.create({
    firstName: 'Riya',
    lastName: 'Patel',
    email: 'riya@glowalchemy.com',
    password: 'password123',
    active: true,
  });
  const userToken = user.generateToken();

  const admin = await AdminModel.create({
    firstName: 'Admin',
    lastName: 'Ops',
    email: 'ops@glowalchemy.com',
    password: 'password123',
    role: 'admin',
    active: true,
  });
  const adminToken = jwt.sign({ id: String(admin._id), type: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  // Mirror Fresh Cleanser: price 339, freeShipping=false, weight=0 -> shipping=4.99, GST=61.02, total=405.01
  const cleanser = await ProductModel.create({
    name: 'Fresh Cleanser',
    slug: 'fresh-cleanser',
    sku: 'FC-001',
    price: 339,
    stock: 10,
    status: 'active',
    visibility: 'public',
    freeShipping: false,
    codAvailable: true,
    codCharge: 0,
    weight: 0,
    createdAt: new Date(),
    managementUpdatedAt: new Date().toISOString(),
    management: {
      pricing: { sellingPrice: 339 },
      inventory: { stockQuantity: 10 },
      shipping: { freeShipping: false, codAvailable: true, codCharge: 0, weightKg: 0 },
    },
  });

  let orderId = '';
  let orderNumber = '';

  await test('COD order matches exact ₹339 + ₹61.02 GST + ₹4.99 shipping = ₹405.01', async () => {
    const r = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        clientRequestId: 'fc-cod-001',
        items: [{ productId: String(cleanser._id), quantity: 1 }],
        customer: { name: 'Riya Patel', email: 'riya@glowalchemy.com', phone: '9876543210' },
        address: { line1: '22 Park Ave', city: 'Pune', state: 'MH', postalCode: '411001', country: 'India' },
      },
    });
    assert.strictEqual(r.status, 201);
    orderId = r.json.id;
    orderNumber = r.json.orderNumber;

    const detail = await api('GET', `/api/orders/${orderId}`, { token: adminToken });
    assert.strictEqual(detail.status, 200);
    const d = detail.json.data;
    assert.strictEqual(d.productSubtotal, 339);
    assert.strictEqual(d.gstAmount, 61.02);
    assert.strictEqual(d.shippingFee, 4.99);
    assert.strictEqual(d.codFee, 0);
    assert.strictEqual(d.grandTotal, 405.01);
    assert.strictEqual(d.codCollectableAmount, 405.01);
    assert.strictEqual(d.paymentCollectionStatus, 'pending_collection');
    assert.strictEqual(d.paymentSettlementStatus, 'pending_remittance');
  });

  await test('Mocked Shiprocket webhook updates AWB, courier, timeline & keeps COD uncollected on delivery', async () => {
    await Shipment.create({
      order: new mongoose.Types.ObjectId(orderId),
      environment: 'production',
      shiprocketOrderId: 'SR-ORD-991',
      shiprocketShipmentId: 'SR-SHIP-991',
      awbNumber: 'AWB123456789',
      courierName: 'Delhivery',
      trackingUrl: 'https://track.example/AWB123456789',
      status: 'new',
    });

    const wShipped = await api('POST', '/api/shiprocket/webhook', {
      headers: { 'x-api-key': 'test-shiprocket-webhook-secret' },
      body: {
        awb: 'AWB123456789',
        order_id: 'SR-ORD-991',
        current_status: 'IN TRANSIT',
        courier_name: 'Delhivery',
        current_timestamp: new Date().toISOString(),
        scans: [{ date: new Date().toISOString(), status: 'IN TRANSIT', activity: 'Dispatched from hub', location: 'Mumbai' }],
      },
    });
    assert.strictEqual(wShipped.status, 200);

    const wDelivered = await api('POST', '/api/shiprocket/webhook', {
      headers: { 'x-api-key': 'test-shiprocket-webhook-secret' },
      body: {
        awb: 'AWB123456789',
        order_id: 'SR-ORD-991',
        current_status: 'DELIVERED',
        courier_name: 'Delhivery',
        current_timestamp: new Date().toISOString(),
      },
    });
    assert.strictEqual(wDelivered.status, 200);

    // Out-of-order regression check: IN TRANSIT after DELIVERED must not regress
    await api('POST', '/api/shiprocket/webhook', {
      headers: { 'x-api-key': 'test-shiprocket-webhook-secret' },
      body: {
        awb: 'AWB123456789',
        order_id: 'SR-ORD-991',
        current_status: 'IN TRANSIT',
        current_timestamp: new Date().toISOString(),
      },
    });

    const timeline = await api('GET', `/api/orders/${orderId}/shipment-timeline`, { token: userToken });
    assert.strictEqual(timeline.status, 200);
    assert.strictEqual(timeline.json.data.shipment.awbNumber, 'AWB123456789');
    assert.strictEqual(timeline.json.data.shipment.courierName, 'Delhivery');
    assert.strictEqual(timeline.json.data.shipment.status, 'delivered');

    // Delivered COD order MUST NOT auto-mark COD payment as collected or settled
    const adminDetail = await api('GET', `/api/orders/${orderId}`, { token: adminToken });
    assert.strictEqual(adminDetail.json.data.paymentCollectionStatus, 'pending_collection');
    assert.strictEqual(adminDetail.json.data.paymentSettlementStatus, 'pending_remittance');
  });

  await test('Cart & Order image lifecycle: relative, galleryImages, colorVariants & historical fallback', async () => {
    const nowIso = new Date().toISOString();
    const imgProd = await ProductModel.create({
      name: 'Serum Drop',
      slug: 'serum-drop',
      sku: 'SD-100',
      price: 499,
      mrp: 599,
      stock: 5,
      status: 'active',
      isPublic: true,
      codAvailable: true,
      image: '',
      galleryImages: ['/api/upload/file/uploads%2Fserum-gallery.png'],
      colorVariants: [
        {
          color: 'rose-gold',
          colorName: 'Rose Gold',
          colorCode: '#b76e79',
          images: ['/api/upload/file/uploads%2Fserum-rose.png'],
        },
      ],
      createdAt: nowIso,
      managementUpdatedAt: nowIso,
    });

    // 1. Add to cart WITHOUT image payload; backend must resolve variant image cleanly
    const addRes = await api('POST', '/api/cart/add', {
      token: userToken,
      body: { productId: String(imgProd._id), quantity: 1, color: 'Rose Gold' },
    });
    assert.strictEqual(addRes.status, 200);
    const cartItems = addRes.json?.items || addRes.json?.cart?.items || addRes.json?.data?.items || [];
    const addedItem = cartItems.find((i) => String(i.product._id) === String(imgProd._id));
    assert(addedItem, 'Added item present in cart');
    assert(
      addedItem.image.startsWith('http://') && addedItem.image.includes('serum-rose.png'),
      `Expected resolved absolute variant image on cart item, got: ${addedItem.image}`
    );
    assert(
      addedItem.product.galleryImages[0].startsWith('http://') &&
      addedItem.product.galleryImages[0].includes('serum-gallery.png'),
      `Expected resolved galleryImages[0], got: ${addedItem.product.galleryImages[0]}`
    );

    // 2. Place COD order WITHOUT selectedImage; backend must snapshot variant image
    const orderRes = await api('POST', '/api/orders/cod', {
      token: userToken,
      body: {
        items: [{ productId: String(imgProd._id), quantity: 1, selectedColor: 'Rose Gold' }],
        address: { line1: '10 Park St', city: 'Mumbai', state: 'MH', postalCode: '400001' },
        customer: { name: 'Test User', email: 'buyer@example.com', phone: '9876543210' },
      },
    });
    assert.strictEqual(orderRes.status, 201);
    const oid = String(orderRes.json.id || orderRes.json?.data?.orderId || '');

    const detailRes = await api('GET', `/api/orders/${oid}`, { token: userToken });
    assert.strictEqual(detailRes.status, 200);
    assert(
      detailRes.json.data.items[0].selectedImage.includes('serum-rose.png'),
      `Expected order detail selectedImage to preserve variant image, got: ${detailRes.json.data.items[0].selectedImage}`
    );

    // 3. Historical order without selectedImage falls back to product galleryImages[0]
    await mongoose.connection.db.collection('orders').updateOne(
      { _id: new mongoose.Types.ObjectId(oid) },
      { $set: { 'items.0.selectedImage': '', 'items.0.selectedColor': '' } }
    );
    const myRes = await api('GET', '/api/orders/my', { token: userToken });
    const histOrder = myRes.json.data.find((o) => String(o.id) === oid);
    assert(
      histOrder.itemsDetail[0].selectedImage.includes('serum-gallery.png'),
      `Expected historical order fallback to galleryImages[0], got: ${histOrder.itemsDetail[0].selectedImage}`
    );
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
