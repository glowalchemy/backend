/**
 * PhonePe unit tests — env resolution, credential isolation, status guards.
 * No DB or network required.
 *
 * Run: node scripts/test-phonepe-unit.js
 */

const assert = require('assert');

// ---------- Env (before requiring service) ----------
process.env.PHONEPE_CLIENT_ID = 'prod-client-id';
process.env.PHONEPE_CLIENT_SECRET = 'prod-secret';
process.env.PHONEPE_CLIENT_VERSION = '1';
process.env.PHONEPE_SANDBOX_CLIENT_ID = 'sandbox-client-id';
process.env.PHONEPE_SANDBOX_CLIENT_SECRET = 'sandbox-secret';
process.env.PHONEPE_SANDBOX_CLIENT_VERSION = '1';
process.env.PHONEPE_SANDBOX_MONGODB_URI = 'mongodb://127.0.0.1:27017/glowalchemy_sandbox_test';
delete process.env.NODE_ENV;
delete process.env.PHONEPE_ALLOW_PROD_IN_DEV;

const svc = require('../src/services/phonepe.service');
const { Env } = require('pg-sdk-node');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}: ${e.message}`);
  }
}

console.log('PhonePe unit tests');

// ---------- getPhonePeSdkEnv ----------
test('UAT resolves to SANDBOX', () => {
  process.env.PHONEPE_ENV = 'UAT';
  assert.strictEqual(svc.getPhonePeSdkEnv(), Env.SANDBOX);
});

test('unset PHONEPE_ENV resolves to SANDBOX', () => {
  delete process.env.PHONEPE_ENV;
  assert.strictEqual(svc.getPhonePeSdkEnv(), Env.SANDBOX);
});

test('PROD forced to SANDBOX when NODE_ENV is not production', () => {
  process.env.PHONEPE_ENV = 'PRODUCTION';
  delete process.env.NODE_ENV;
  delete process.env.PHONEPE_ALLOW_PROD_IN_DEV;
  assert.strictEqual(svc.getPhonePeSdkEnv(), Env.SANDBOX);
});

test('PROD resolves to PRODUCTION when NODE_ENV=production', () => {
  process.env.PHONEPE_ENV = 'PRODUCTION';
  process.env.NODE_ENV = 'production';
  assert.strictEqual(svc.getPhonePeSdkEnv(), Env.PRODUCTION);
});

test('PROD resolves to PRODUCTION with PHONEPE_ALLOW_PROD_IN_DEV=true', () => {
  process.env.PHONEPE_ENV = 'PROD';
  delete process.env.NODE_ENV;
  process.env.PHONEPE_ALLOW_PROD_IN_DEV = 'true';
  assert.strictEqual(svc.getPhonePeSdkEnv(), Env.PRODUCTION);
});
process.env.NODE_ENV = 'test';
delete process.env.PHONEPE_ALLOW_PROD_IN_DEV;

// ---------- Credential isolation ----------
test('sandbox prefers PHONEPE_SANDBOX_* credentials', () => {
  process.env.PHONEPE_ENV = 'UAT';
  const creds = svc.getPhonePeCredentials(Env.SANDBOX);
  assert.strictEqual(creds.clientId, 'sandbox-client-id');
  assert.strictEqual(creds.clientSecret, 'sandbox-secret');
});

test('sandbox NEVER falls back to PHONEPE_CLIENT_* production credentials', () => {
  delete process.env.PHONEPE_SANDBOX_CLIENT_ID;
  delete process.env.PHONEPE_SANDBOX_CLIENT_SECRET;
  delete process.env.PHONEPE_SANDBOX_CLIENT_VERSION;
  const creds = svc.getPhonePeCredentials(Env.SANDBOX);
  assert.strictEqual(creds.clientId, '');
  assert.strictEqual(creds.clientSecret, '');
  assert.strictEqual(creds.clientVersion, '');
  assert.strictEqual(svc.isPhonePeConfigured(), false);
  // restore sandbox vars
  process.env.PHONEPE_SANDBOX_CLIENT_ID = 'sandbox-client-id';
  process.env.PHONEPE_SANDBOX_CLIENT_SECRET = 'sandbox-secret';
  process.env.PHONEPE_SANDBOX_CLIENT_VERSION = '1';
});

test('production NEVER uses sandbox credentials', () => {
  process.env.PHONEPE_ENV = 'PRODUCTION';
  process.env.NODE_ENV = 'production';
  const creds = svc.getPhonePeCredentials(Env.PRODUCTION);
  assert.strictEqual(creds.clientId, 'prod-client-id');
  // restore sandbox vars + env
  process.env.PHONEPE_SANDBOX_CLIENT_ID = 'sandbox-client-id';
  process.env.PHONEPE_SANDBOX_CLIENT_SECRET = 'sandbox-secret';
  process.env.PHONEPE_SANDBOX_CLIENT_VERSION = '1';
  process.env.PHONEPE_ENV = 'UAT';
  process.env.NODE_ENV = 'test';
});

// ---------- Sandbox DB isolation ----------
test('requiresPhonePeSandboxDb: explicit UAT requires isolation', () => {
  process.env.PHONEPE_ENV = 'UAT';
  process.env.NODE_ENV = 'test';
  assert.strictEqual(svc.requiresPhonePeSandboxDb(), true);
});

test('requiresPhonePeSandboxDb: production runtime with unset PHONEPE_ENV requires isolation', () => {
  delete process.env.PHONEPE_ENV;
  process.env.NODE_ENV = 'production';
  assert.strictEqual(svc.getPhonePeSdkEnv(), Env.SANDBOX);
  assert.strictEqual(svc.requiresPhonePeSandboxDb(), true);
  process.env.NODE_ENV = 'test';
});

test('requiresPhonePeSandboxDb: PRODUCTION env does not require sandbox DB', () => {
  process.env.PHONEPE_ENV = 'PRODUCTION';
  process.env.NODE_ENV = 'production';
  assert.strictEqual(svc.requiresPhonePeSandboxDb(), false);
  process.env.PHONEPE_ENV = 'UAT';
  process.env.NODE_ENV = 'test';
});

test('assertPhonePeSandboxDbIsolation passes with valid sandbox URI', () => {
  process.env.PHONEPE_ENV = 'UAT';
  process.env.NODE_ENV = 'test';
  process.env.PHONEPE_SANDBOX_MONGODB_URI = 'mongodb://127.0.0.1:27017/glowalchemy_sandbox_test';
  assert.doesNotThrow(() => svc.assertPhonePeSandboxDbIsolation());
});

test('assertPhonePeSandboxDbIsolation throws when URI missing', () => {
  const saved = process.env.PHONEPE_SANDBOX_MONGODB_URI;
  delete process.env.PHONEPE_SANDBOX_MONGODB_URI;
  assert.throws(
    () => svc.assertPhonePeSandboxDbIsolation(),
    (e) => e && e.code === 'PHONEPE_SANDBOX_DB_ISOLATION',
  );
  process.env.PHONEPE_SANDBOX_MONGODB_URI = saved;
});

test('assertPhonePeSandboxDbIsolation throws when URI identical to MONGODB_URI', () => {
  const savedSandbox = process.env.PHONEPE_SANDBOX_MONGODB_URI;
  const savedProd = process.env.MONGODB_URI;
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/glowalchemy_prod';
  process.env.PHONEPE_SANDBOX_MONGODB_URI = process.env.MONGODB_URI;
  assert.throws(
    () => svc.assertPhonePeSandboxDbIsolation(),
    (e) => e && e.code === 'PHONEPE_SANDBOX_DB_ISOLATION',
  );
  if (savedSandbox === undefined) delete process.env.PHONEPE_SANDBOX_MONGODB_URI;
  else process.env.PHONEPE_SANDBOX_MONGODB_URI = savedSandbox;
  if (savedProd === undefined) delete process.env.MONGODB_URI;
  else process.env.MONGODB_URI = savedProd;
});

test('assertPhonePeSandboxDbIsolation throws when db name lacks sandbox|test', () => {
  const saved = process.env.PHONEPE_SANDBOX_MONGODB_URI;
  process.env.PHONEPE_SANDBOX_MONGODB_URI = 'mongodb://127.0.0.1:27017/glowalchemy_prod';
  assert.throws(
    () => svc.assertPhonePeSandboxDbIsolation(),
    (e) => e && e.code === 'PHONEPE_SANDBOX_DB_ISOLATION',
  );
  process.env.PHONEPE_SANDBOX_MONGODB_URI = saved;
});

// ---------- isPhonePeEnabled ----------
test('PHONEPE_ENABLED defaults to enabled', () => {
  delete process.env.PHONEPE_ENABLED;
  assert.strictEqual(svc.isPhonePeEnabled(), true);
});
test('PHONEPE_ENABLED=false disables', () => {
  process.env.PHONEPE_ENABLED = 'false';
  assert.strictEqual(svc.isPhonePeEnabled(), false);
  delete process.env.PHONEPE_ENABLED;
});

// ---------- Status normalization ----------
const routeTest = require('../src/routes/payments')._test;

test('normalizePaymentStatusFromPhonePe maps states', () => {
  assert.strictEqual(routeTest.normalizePaymentStatusFromPhonePe('COMPLETED'), 'completed');
  assert.strictEqual(routeTest.normalizePaymentStatusFromPhonePe('SUCCESS'), 'completed');
  assert.strictEqual(routeTest.normalizePaymentStatusFromPhonePe('FAILED'), 'failed');
  assert.strictEqual(routeTest.normalizePaymentStatusFromPhonePe('PENDING'), 'pending');
  assert.strictEqual(routeTest.normalizePaymentStatusFromPhonePe('INITIATED'), 'pending');
  assert.strictEqual(routeTest.normalizePaymentStatusFromPhonePe('REFUNDED'), 'refunded');
});

test('guardPaymentStatusRegression blocks completed->pending', () => {
  assert.strictEqual(routeTest.guardPaymentStatusRegression('completed', 'pending'), 'completed');
  assert.strictEqual(routeTest.guardPaymentStatusRegression('completed', 'failed'), 'completed');
});

test('guardPaymentStatusRegression allows completed->refunded', () => {
  assert.strictEqual(routeTest.guardPaymentStatusRegression('completed', 'refunded'), 'refunded');
});

test('guardPaymentStatusRegression makes refunded terminal', () => {
  assert.strictEqual(routeTest.guardPaymentStatusRegression('refunded', 'completed'), 'refunded');
  assert.strictEqual(routeTest.guardPaymentStatusRegression('refunded', 'pending'), 'refunded');
});

test('guardPaymentStatusRegression allows pending->completed/failed', () => {
  assert.strictEqual(routeTest.guardPaymentStatusRegression('pending', 'completed'), 'completed');
  assert.strictEqual(routeTest.guardPaymentStatusRegression('pending', 'failed'), 'failed');
  assert.strictEqual(routeTest.guardPaymentStatusRegression('failed', 'pending'), 'pending');
});

test('extractPhonePeDetails parses webhook payload', () => {
  const d = routeTest.extractPhonePeDetails({
    event: 'payment.success',
    payload: {
      merchantOrderId: 'phonepe_123_abc',
      state: 'COMPLETED',
      orderId: 'PP_ORDER_1',
      paymentDetails: [{ amount: 50000, transactionId: 'TXN1', paymentMode: 'UPI', vpa: 'user@upi' }],
    },
  });
  assert.strictEqual(d.merchantOrderId, 'phonepe_123_abc');
  assert.strictEqual(d.state, 'COMPLETED');
  assert.strictEqual(d.amount, 50000);
  assert.strictEqual(d.transactionId, 'TXN1');
});

// ---------- Refund SDK disabled-mode guards (async) ----------
(async () => {
  const refundArgs = { providerOrderId: 'MOID_TEST', refundId: 'r_test', amountRupees: 10 };
  const CRED_KEYS = [
    'PHONEPE_CLIENT_ID', 'PHONEPE_CLIENT_SECRET', 'PHONEPE_CLIENT_VERSION',
    'PHONEPE_SANDBOX_CLIENT_ID', 'PHONEPE_SANDBOX_CLIENT_SECRET', 'PHONEPE_SANDBOX_CLIENT_VERSION',
  ];

  try {
    process.env.PHONEPE_ENABLED = 'false';
    await assert.rejects(
      svc.initiatePhonePeRefundSDK(refundArgs),
      (e) => e && e.code === 'PHONEPE_DISABLED',
    );
    passed++;
    console.log('  PASS initiatePhonePeRefundSDK rejects PHONEPE_DISABLED before client');
  } catch (e) {
    failed++;
    console.error(`  FAIL initiatePhonePeRefundSDK disabled guard: ${e.message}`);
  } finally {
    delete process.env.PHONEPE_ENABLED;
  }

  const savedCreds = {};
  for (const k of CRED_KEYS) savedCreds[k] = process.env[k];
  try {
    for (const k of CRED_KEYS) delete process.env[k];
    process.env.PHONEPE_ENABLED = 'true';
    await assert.rejects(
      svc.initiatePhonePeRefundSDK(refundArgs),
      (e) => e && e.code === 'PHONEPE_NOT_CONFIGURED',
    );
    passed++;
    console.log('  PASS initiatePhonePeRefundSDK rejects PHONEPE_NOT_CONFIGURED before client');
  } catch (e) {
    failed++;
    console.error(`  FAIL initiatePhonePeRefundSDK unconfigured guard: ${e.message}`);
  } finally {
    for (const k of CRED_KEYS) {
      if (savedCreds[k] === undefined) delete process.env[k];
      else process.env[k] = savedCreds[k];
    }
    process.env.PHONEPE_ENABLED = 'true';
  }

  try {
    let clientCalled = false;
    const origGetClient = svc.getPhonePeClient;
    svc.getPhonePeClient = () => ({
      refund: async () => { clientCalled = true; return { ok: true }; },
    });
    const res = await svc.initiatePhonePeRefundSDK(refundArgs);
    assert.strictEqual(clientCalled, true);
    assert.deepStrictEqual(res, { ok: true });
    svc.getPhonePeClient = origGetClient;
    passed++;
    console.log('  PASS initiatePhonePeRefundSDK reaches client when enabled+configured');
  } catch (e) {
    failed++;
    console.error(`  FAIL initiatePhonePeRefundSDK happy path: ${e.message}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
