/**
 * Unit smoke tests for Shiprocket integration pieces that do not require
 * MongoDB or live Shiprocket credentials.
 * Run: node scripts/test-shiprocket-unit.js
 */
const assert = require('assert');

const { normalizeShiprocketStatus, isForwardOrEqual } = require('../src/services/shiprocketStatus');
const { buildAdhocOrderPayloadFromOrder, normalizePincode, isShiprocketConfigured } = require('../src/services/shiprocket.service');
const { ensureShipmentForOrder, toShiprocketPaymentMethod } = require('../src/services/shipmentLifecycle');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

// --- Status normalization ---
const statusCases = [
  ['IN TRANSIT', 'shipped'],
  ['DELIVERED', 'delivered'],
  ['RTO INITIATED', 'return_initiated'],
  ['RTO DELIVERED', 'returned'],
  ['RTO IN TRANSIT', 'return_in_transit'],
  ['RTO CANCELLED', null],
  ['PICKED UP', 'shipped'],
  ['MANIFEST GENERATED', 'processing'],
  ['OUT FOR DELIVERY', 'shipped'],
  ['CANCELLED', 'cancelled'],
  ['SOME RANDOM LABEL', null],
  ['', null],
];
for (const [input, expected] of statusCases) {
  check(`normalize "${input}" -> ${expected}`, () => assert.strictEqual(normalizeShiprocketStatus(input), expected));
}

check('no regression shipped->new', () => assert.strictEqual(isForwardOrEqual('shipped', 'new'), false));
check('forward new->shipped', () => assert.strictEqual(isForwardOrEqual('new', 'shipped'), true));
check('terminal delivered never regresses', () => assert.strictEqual(isForwardOrEqual('delivered', 'shipped'), false));
check('delivered can enter return leg', () => assert.strictEqual(isForwardOrEqual('delivered', 'return_initiated'), true));
check('returned is fully terminal', () => assert.strictEqual(isForwardOrEqual('returned', 'shipped'), false));
check('cancelled is forward-allowed exception', () => assert.strictEqual(isForwardOrEqual('shipped', 'cancelled'), true));

// --- Pincode ---
check('pincode normalize', () => {
  assert.strictEqual(normalizePincode('110001'), '110001');
  assert.strictEqual(normalizePincode('11000 1'), '110001');
  assert.strictEqual(normalizePincode('12345'), '');
  assert.strictEqual(normalizePincode('abcdef'), '');
});

// --- Payment method mapping ---
check('payment method mapping', () => {
  assert.strictEqual(toShiprocketPaymentMethod({ paymentMethod: 'cod' }), 'COD');
  assert.strictEqual(toShiprocketPaymentMethod({ paymentMethod: 'phonepe' }), 'Prepaid');
  assert.strictEqual(toShiprocketPaymentMethod({}), 'Prepaid');
});

// --- Adhoc payload ---
process.env.SHIPROCKET_PICKUP_LOCATION = 'Primary';
const order = {
  orderNumber: 'ORD-TEST-1',
  customer: { name: 'Test', email: 't@e.st', phone: '9999999999' },
  address: { line1: 'x', city: 'Delhi', state: 'DL', postalCode: '110001', country: 'India' },
  items: [{ name: 'Serum', sku: 'SKU1', quantity: 2, price: 500 }],
  subtotal: 1000, shipping: 50, tax: 180, total: 1230, codCharge: 0,
};
check('adhoc payload COD', () => {
  const p = buildAdhocOrderPayloadFromOrder(order, { paymentMethod: 'COD', packageInfo: { weight: 0.4, length: 10, breadth: 10, height: 10 } });
  assert.strictEqual(p.billing_pincode, '110001');
  assert.strictEqual(p.cod_amount, 1230);
  assert.strictEqual(p.payment_method, 'COD');
  assert.strictEqual(p.weight, 0.4);
  assert.strictEqual(p.order_items.length, 1);
});
check('adhoc payload rejects bad pincode', () => {
  assert.throws(
    () => buildAdhocOrderPayloadFromOrder({ ...order, address: { ...order.address, postalCode: '123' } }, { paymentMethod: 'COD', packageInfo: { weight: 1, length: 1, breadth: 1, height: 1 } }),
    (e) => e.code === 'INVALID_PINCODE',
  );
});
check('adhoc payload requires pickup location', () => {
  const prev = process.env.SHIPROCKET_PICKUP_LOCATION;
  delete process.env.SHIPROCKET_PICKUP_LOCATION;
  try {
    assert.throws(
      () => buildAdhocOrderPayloadFromOrder(order, { paymentMethod: 'COD', packageInfo: { weight: 1, length: 1, breadth: 1, height: 1 } }),
      (e) => e.code === 'SHIPROCKET_NOT_CONFIGURED',
    );
  } finally {
    process.env.SHIPROCKET_PICKUP_LOCATION = prev;
  }
});

check('configured flag reflects env', () => {
  // Without credentials this must be false; with them true. Either is valid — just no throw.
  assert.strictEqual(typeof isShiprocketConfigured(), 'boolean');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
