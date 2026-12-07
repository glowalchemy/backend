/**
 * PhonePe Payment Gateway service (PG v2 — Standard Checkout).
 *
 * Authentication: OAuth2-style client credentials (clientId / clientSecret /
 * clientVersion) via the official `pg-sdk-node` SDK. The legacy PG v1
 * Salt Key / Salt Index + X-VERIFY scheme is NOT used for payments or refunds.
 *
 * Environment resolution:
 *   PHONEPE_ENV=PRODUCTION|PROD|LIVE  -> Env.PRODUCTION (requires NODE_ENV=production
 *                                        or PHONEPE_ALLOW_PROD_IN_DEV=true)
 *   anything else (UAT/SANDBOX/unset) -> Env.SANDBOX
 *
 * Credential isolation:
 *   SANDBOX  -> PHONEPE_SANDBOX_CLIENT_ID / _SECRET / _VERSION ONLY.
 *               No fallback to PHONEPE_CLIENT_* (those may hold production
 *               credentials); missing sandbox credentials fail closed.
 *   PRODUCTION -> PHONEPE_CLIENT_* only. Sandbox credentials are never used
 *               against the production endpoint and vice versa.
 *
 * Sandbox database isolation:
 *   When the resolved SDK env is SANDBOX on an explicit sandbox/UAT PHONEPE_ENV
 *   or on a production runtime, all PhonePe payment/order/refund mutations
 *   must run against PHONEPE_SANDBOX_MONGODB_URI (db name must contain
 *   "sandbox" or "test" and differ from MONGODB_URI). See
 *   assertPhonePeSandboxDbIsolation().
 */

const mongoose = require('mongoose');
const { Env, StandardCheckoutClient, RefundRequest } = require('pg-sdk-node');

const PHONEPE_MIN_AMOUNT_PAISE = 100; // PhonePe minimum order amount (₹1)

function getPhonePeRawEnv() {
  return String(process.env.PHONEPE_ENV || '').trim().toUpperCase();
}

function isPhonePeSandboxExplicit() {
  return ['UAT', 'SANDBOX', 'TEST'].includes(getPhonePeRawEnv());
}

function getPhonePeSandboxMongoUri() {
  return String(process.env.PHONEPE_SANDBOX_MONGODB_URI || '').trim();
}

function mongoDbNameFromUri(uri) {
  try {
    const u = new URL(String(uri || ''));
    return String(u.pathname || '').replace(/^\/+/, '') || '';
  } catch {
    return '';
  }
}

// Sandbox/UAT PhonePe traffic must NEVER touch the production database.
// Required whenever the resolved SDK env is SANDBOX and either PHONEPE_ENV
// explicitly selects sandbox/UAT or the runtime is production (covers the
// unset-PHONEPE_ENV production case, which resolves to SANDBOX).
function requiresPhonePeSandboxDb() {
  if (getPhonePeSdkEnv() !== Env.SANDBOX) return false;
  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
  return isPhonePeSandboxExplicit() || nodeEnv === 'production';
}

function assertPhonePeSandboxDbIsolation() {
  if (!requiresPhonePeSandboxDb()) return { ok: true };
  const problems = [];
  const sandboxUri = getPhonePeSandboxMongoUri();
  const prodUri = String(process.env.MONGODB_URI || '').trim();
  if (!sandboxUri) {
    problems.push('PHONEPE_SANDBOX_MONGODB_URI is not set');
  } else {
    if (prodUri && sandboxUri === prodUri) {
      problems.push('PHONEPE_SANDBOX_MONGODB_URI is identical to MONGODB_URI');
    }
    const expectedDb = mongoDbNameFromUri(sandboxUri);
    if (expectedDb && !/sandbox|test/i.test(expectedDb)) {
      problems.push(`sandbox database name "${expectedDb}" does not contain "sandbox" or "test"`);
    }
    if (mongoose.connection.readyState === 1) {
      const connectedDb = String(mongoose.connection.db?.databaseName || '');
      if (connectedDb) {
        if (expectedDb && connectedDb !== expectedDb) {
          problems.push(
            `connected database "${connectedDb}" does not match sandbox URI database "${expectedDb}"`,
          );
        }
        if (!/sandbox|test/i.test(connectedDb)) {
          problems.push(`connected database "${connectedDb}" is not a sandbox/test database`);
        }
      }
    }
  }
  if (problems.length) {
    const err = new Error(`PhonePe sandbox DB isolation check failed: ${problems.join('; ')}`);
    err.statusCode = 503;
    err.code = 'PHONEPE_SANDBOX_DB_ISOLATION';
    throw err;
  }
  return { ok: true };
}

function getPhonePeSdkEnv() {
  const raw = getPhonePeRawEnv();
  const wantsProd = raw === 'PROD' || raw === 'PRODUCTION' || raw === 'LIVE';
  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
  const isNodeProd = nodeEnv === 'production';
  const allowProdInDev = String(process.env.PHONEPE_ALLOW_PROD_IN_DEV || '').trim().toLowerCase() === 'true';

  console.log('[PhonePe Env Check]', {
    PHONEPE_ENV: raw,
    wantsProd,
    NODE_ENV: nodeEnv,
    isNodeProd,
    PHONEPE_ALLOW_PROD_IN_DEV: allowProdInDev,
    willUseProduction: wantsProd && (isNodeProd || allowProdInDev),
  });

  // Most common cause of 401 Invalid Client: sandbox credentials used against production env.
  // To avoid accidental prod calls during local development, require an explicit override.
  if (wantsProd && !isNodeProd && !allowProdInDev) {
    console.log('[PhonePe Env Check] FORCING SANDBOX: Production requested but NODE_ENV is not "production" and PHONEPE_ALLOW_PROD_IN_DEV is not "true"');
    return Env.SANDBOX;
  }

  return wantsProd ? Env.PRODUCTION : Env.SANDBOX;
}

function isPhonePeEnabled() {
  const raw = String(process.env.PHONEPE_ENABLED || 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'no';
}

function getPhonePeCredentials(resolvedEnv) {
  const isSandbox = resolvedEnv === Env.SANDBOX;
  const prefix = isSandbox ? 'PHONEPE_SANDBOX_' : 'PHONEPE_';

  let clientId = String(process.env[`${prefix}CLIENT_ID`] || '').trim();
  let clientSecret = String(process.env[`${prefix}CLIENT_SECRET`] || '').trim();
  let clientVersion = String(process.env[`${prefix}CLIENT_VERSION`] || '').trim();

  // Sandbox NEVER falls back to primary PHONEPE_CLIENT_* vars — those may
  // hold production credentials. Missing sandbox credentials fail closed.
  return { clientId, clientSecret, clientVersion };
}

function isPhonePeConfigured() {
  const resolvedEnv = getPhonePeSdkEnv();
  const { clientId, clientSecret, clientVersion } = getPhonePeCredentials(resolvedEnv);
  return Boolean(clientId && clientSecret && clientVersion);
}

let phonePeClientSingleton = null;
let phonePeClientInitLogged = false;

function getPhonePeClient() {
  if (phonePeClientSingleton) return phonePeClientSingleton;

  const resolvedEnv = getPhonePeSdkEnv();
  const { clientId, clientSecret, clientVersion } = getPhonePeCredentials(resolvedEnv);

  if (!phonePeClientInitLogged) {
    phonePeClientInitLogged = true;
    const cid = clientId;
    const cidMasked = cid ? `${cid.slice(0, 6)}...${cid.slice(-4)}` : '';
    console.log('[PhonePe SDK] init', {
      env: getPhonePeRawEnv() || 'SANDBOX',
      resolvedEnv: resolvedEnv === Env.PRODUCTION ? 'PRODUCTION' : 'SANDBOX',
      nodeEnv: process.env.NODE_ENV,
      clientId: cidMasked,
      clientSecretLen: clientSecret ? clientSecret.length : 0,
      clientVersion,
      credentialSource: resolvedEnv === Env.SANDBOX && process.env.PHONEPE_SANDBOX_CLIENT_ID ? 'PHONEPE_SANDBOX_*' : 'PHONEPE_*',
    });
  }

  if (!clientId || !clientSecret || !clientVersion) {
    console.warn('PhonePe payment integration not configured. Payment functionality will be limited.');
    return {
      createTransaction: async () => ({ success: false, message: 'Payment service not configured' }),
      statusByTransactionId: async () => ({ success: false, message: 'Payment service not configured' }),
    };
  }

  phonePeClientSingleton = new StandardCheckoutClient(clientId, clientSecret, clientVersion, resolvedEnv, false);
  return phonePeClientSingleton;
}

/** Test hook: reset the singleton between tests. */
function resetPhonePeClient() {
  phonePeClientSingleton = null;
  phonePeClientInitLogged = false;
}

/**
 * Initiate a refund via the PG v2 SDK (RefundRequest).
 * Returns the SDK response. Throws on failure.
 */
async function initiatePhonePeRefundSDK({ providerOrderId, refundId, amountRupees }) {
  // Central fail-closed guard: no refund may reach the provider when the
  // integration is disabled or credentials are missing.
  if (!isPhonePeEnabled()) {
    const err = new Error('PhonePe is disabled (PHONEPE_ENABLED=false)');
    err.statusCode = 503;
    err.code = 'PHONEPE_DISABLED';
    throw err;
  }
  if (!isPhonePeConfigured()) {
    const err = new Error('PhonePe is not configured');
    err.statusCode = 503;
    err.code = 'PHONEPE_NOT_CONFIGURED';
    throw err;
  }
  assertPhonePeSandboxDbIsolation();

  // Call through module.exports so tests can stub getPhonePeClient.
  const client = module.exports.getPhonePeClient();
  if (typeof client.refund !== 'function') {
    throw new Error('PhonePe client does not support refunds (not configured)');
  }
  const refundAmountPaise = Math.round(Number(amountRupees) * 100);
  const refundRequest = RefundRequest.builder()
    .merchantRefundId(String(refundId))
    .originalMerchantOrderId(String(providerOrderId))
    .amount(refundAmountPaise)
    .build();
  return client.refund(refundRequest);
}

module.exports = {
  PHONEPE_MIN_AMOUNT_PAISE,
  Env,
  getPhonePeRawEnv,
  isPhonePeSandboxExplicit,
  getPhonePeSdkEnv,
  isPhonePeEnabled,
  isPhonePeConfigured,
  getPhonePeCredentials,
  getPhonePeSandboxMongoUri,
  requiresPhonePeSandboxDb,
  assertPhonePeSandboxDbIsolation,
  getPhonePeClient,
  resetPhonePeClient,
  initiatePhonePeRefundSDK,
};
