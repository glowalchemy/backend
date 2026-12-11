/**
 * Direct UPI Payment Service
 *
 * Implements NPCI-compliant dynamic UPI QR/Intent generation and fail-closed
 * server-side verification for Direct UPI payments.
 *
 * Security & Compliance:
 *  - Disabled by default (DIRECT_UPI_ENABLED=false).
 *  - Automatic verification disabled by default (DIRECT_UPI_AUTO_VERIFY=false).
 *  - Never uses SMS/email scraping, browser automation, or unofficial bank APIs.
 *  - When DIRECT_UPI_AUTO_VERIFY=true, requires an official HTTPS merchant PSP/bank
 *    API + HMAC-SHA256 webhook secret.
 *  - When DIRECT_UPI_AUTO_VERIFY=false, customer UTR submission only moves payment
 *    to `under_review` / `manual_review_required`; only an authenticated admin with
 *    bank-side evidence and unique UTR can reconcile to `completed`.
 */

const crypto = require('crypto');
const axios = require('axios');

const VERIFIED_AUTO_VERIFY_PROVIDERS = new Set([]);

function isDirectUpiEnabled() {
  const raw = String(process.env.DIRECT_UPI_ENABLED ?? 'false').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function getDirectUpiEnv() {
  const wantsProd = ['PRODUCTION', 'PROD', 'LIVE'].includes(
    String(process.env.DIRECT_UPI_ENV || '').trim().toUpperCase(),
  );
  const isNodeProd = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const allowProdInDev = String(process.env.DIRECT_UPI_ALLOW_PROD_IN_DEV || '').trim().toLowerCase() === 'true';
  return wantsProd && (isNodeProd || allowProdInDev) ? 'PRODUCTION' : 'SANDBOX';
}

function isDirectUpiAutoVerifyRequested() {
  const raw = String(process.env.DIRECT_UPI_AUTO_VERIFY ?? 'false').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function isDirectUpiAutoVerifyEnabled() {
  // BLOCKED: Never allow automatic verification to be enabled accidentally
  // without a verified, onboarded PSP/bank-specific provider implementation.
  if (!isDirectUpiAutoVerifyRequested()) return false;
  const cfg = getDirectUpiConfig();
  return VERIFIED_AUTO_VERIFY_PROVIDERS.has(cfg.provider);
}

function getDirectUpiExpiryMinutes() {
  const raw = Number(process.env.DIRECT_UPI_PAYMENT_EXPIRY_MINUTES ?? 15);
  return Number.isFinite(raw) && raw >= 5 && raw <= 120 ? Math.round(raw) : 15;
}

function getDirectUpiConfig() {
  const env = getDirectUpiEnv();
  if (env === 'SANDBOX') {
    return {
      env,
      provider: String(process.env.DIRECT_UPI_SANDBOX_PROVIDER || process.env.DIRECT_UPI_PROVIDER || 'manual').trim().toLowerCase(),
      merchantId: String(process.env.DIRECT_UPI_SANDBOX_MERCHANT_ID || '').trim(),
      merchantName: String(process.env.DIRECT_UPI_SANDBOX_MERCHANT_NAME || process.env.DIRECT_UPI_MERCHANT_NAME || 'GlowAlchemy').trim(),
      vpa: String(process.env.DIRECT_UPI_SANDBOX_VPA || '').trim(),
      mcc: String(process.env.DIRECT_UPI_SANDBOX_MCC || process.env.DIRECT_UPI_MCC || '5977').trim(),
      apiBaseUrl: String(process.env.DIRECT_UPI_SANDBOX_API_BASE_URL || '').trim(),
      apiKey: String(process.env.DIRECT_UPI_SANDBOX_API_KEY || '').trim(),
      apiSecret: String(process.env.DIRECT_UPI_SANDBOX_API_SECRET || '').trim(),
      webhookSecret: String(process.env.DIRECT_UPI_SANDBOX_WEBHOOK_SECRET || '').trim(),
    };
  }
  return {
    env,
    provider: String(process.env.DIRECT_UPI_PROVIDER || 'manual').trim().toLowerCase(),
    merchantId: String(process.env.DIRECT_UPI_MERCHANT_ID || '').trim(),
    merchantName: String(process.env.DIRECT_UPI_MERCHANT_NAME || 'GlowAlchemy').trim(),
    vpa: String(process.env.DIRECT_UPI_VPA || '').trim(),
    mcc: String(process.env.DIRECT_UPI_MCC || '5977').trim(),
    apiBaseUrl: String(process.env.DIRECT_UPI_API_BASE_URL || '').trim(),
    apiKey: String(process.env.DIRECT_UPI_API_KEY || '').trim(),
    apiSecret: String(process.env.DIRECT_UPI_API_SECRET || '').trim(),
    webhookSecret: String(process.env.DIRECT_UPI_WEBHOOK_SECRET || '').trim(),
  };
}

function isValidVpa(vpa) {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z0-9.-]{2,64}$/.test(String(vpa || '').trim());
}

function isDirectUpiConfigured() {
  const cfg = getDirectUpiConfig();
  if (!isValidVpa(cfg.vpa) || !cfg.merchantName) return false;
  // Fail closed if automatic verification is requested without a verified provider adapter.
  if (isDirectUpiAutoVerifyRequested()) {
    if (!VERIFIED_AUTO_VERIFY_PROVIDERS.has(cfg.provider)) return false;
    if (!cfg.apiBaseUrl || !cfg.apiBaseUrl.startsWith('https://')) return false;
    if (!cfg.apiKey || !cfg.apiSecret || !cfg.webhookSecret) return false;
  }
  return true;
}

function assertDirectUpiSandboxDbIsolation() {
  if (getDirectUpiEnv() !== 'SANDBOX') return;
  const prodUri = String(process.env.MONGODB_URI || '').trim();
  const sandboxUri = String(process.env.DIRECT_UPI_SANDBOX_MONGODB_URI || '').trim();
  if (!sandboxUri) {
    const err = new Error('DIRECT_UPI_SANDBOX_MONGODB_URI is required in SANDBOX mode');
    err.statusCode = 503;
    err.code = 'DIRECT_UPI_SANDBOX_DB_MISSING';
    throw err;
  }
  const dbName = (sandboxUri.split('/').pop() || '').split('?')[0];
  if (sandboxUri === prodUri || !/sandbox|test/i.test(dbName)) {
    const err = new Error('DIRECT_UPI_SANDBOX_MONGODB_URI must point to a dedicated sandbox/test database');
    err.statusCode = 503;
    err.code = 'DIRECT_UPI_SANDBOX_DB_UNSAFE';
    throw err;
  }
}

/**
 * Build NPCI-compliant UPI payment URI & app-specific intent links.
 * Amount is always formatted to 2 decimal places from server-authoritative rupees.
 */
function buildNpciUpiUri({ vpa, merchantName, merchantOrderId, amountRupees, note, mcc }) {
  const amt = (Math.round(Number(amountRupees || 0) * 100) / 100).toFixed(2);
  const params = new URLSearchParams({
    pa: String(vpa).trim(),
    pn: String(merchantName || 'GlowAlchemy').trim().slice(0, 50),
    tr: String(merchantOrderId).trim().slice(0, 35),
    tn: String(note || `Order ${merchantOrderId}`).trim().slice(0, 50),
    am: amt,
    cu: 'INR',
  });
  if (mcc) params.set('mc', String(mcc).trim());
  const qs = params.toString();
  const upiUri = `upi://pay?${qs}`;
  return {
    upiUri,
    intentLinks: {
      generic: upiUri,
      gpay: `tez://upi/pay?${qs}`,
      phonepe: `phonepe://pay?${qs}`,
      paytm: `paytmmp://pay?${qs}`,
      bhim: upiUri,
    },
  };
}

function timingSafeEqualHex(a, b) {
  const aa = Buffer.from(String(a || '').trim().toLowerCase(), 'utf8');
  const bb = Buffer.from(String(b || '').trim().toLowerCase(), 'utf8');
  if (aa.length === 0 || aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function verifyDirectUpiWebhookSignature(rawBody, signatureHeader) {
  const cfg = getDirectUpiConfig();
  if (!cfg.webhookSecret) {
    return { ok: false, reason: 'Missing DIRECT_UPI_WEBHOOK_SECRET' };
  }
  const got = String(signatureHeader || '').trim().replace(/^sha256=/i, '');
  if (!got) {
    return { ok: false, reason: 'Missing webhook signature header' };
  }
  const payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = crypto.createHmac('sha256', cfg.webhookSecret).update(payload).digest('hex');
  return timingSafeEqualHex(expected, got)
    ? { ok: true }
    : { ok: false, reason: 'Invalid webhook signature' };
}

/**
 * Query authorized merchant PSP/bank API when DIRECT_UPI_AUTO_VERIFY=true.
 * Fail-closed when auto-verify is disabled or misconfigured.
 */
async function verifyDirectUpiWithProvider(payment) {
  if (!isDirectUpiAutoVerifyEnabled()) {
    return {
      ok: false,
      verified: false,
      mode: 'manual_reconciliation',
      status: payment?.status || 'pending',
      reason: 'Automatic verification is disabled; awaiting authorized bank/admin reconciliation.',
    };
  }

  const cfg = getDirectUpiConfig();
  if (!cfg.apiBaseUrl || !cfg.apiBaseUrl.startsWith('https://') || !cfg.apiKey || !cfg.apiSecret) {
    return {
      ok: false,
      verified: false,
      mode: 'misconfigured',
      status: payment?.status || 'pending',
      reason: 'Authorized Direct UPI provider API is not configured.',
    };
  }

  const url = `${cfg.apiBaseUrl.replace(/\/+$/, '')}/payments/status/${encodeURIComponent(payment.providerOrderId)}`;
  const resp = await axios.get(url, {
    timeout: 10000,
    headers: {
      'X-Api-Key': cfg.apiKey,
      'X-Merchant-Id': cfg.merchantId,
    },
  });

  const data = resp?.data || {};
  const state = String(data.status || data.state || '').trim().toUpperCase();
  return {
    ok: true,
    verified: state === 'COMPLETED' || state === 'SUCCESS' || state === 'PAID',
    state,
    utr: String(data.utr || data.bankReference || data.transactionId || '').trim(),
    amountPaise: Number(data.amountPaise ?? (Number(data.amount || 0) * 100)) || 0,
    currency: String(data.currency || 'INR').trim().toUpperCase(),
    merchantVpa: String(data.merchantVpa || data.vpa || '').trim(),
    raw: data,
  };
}

function isValidUtr(utr) {
  return /^\d{12}$/.test(String(utr || '').trim());
}

module.exports = {
  VERIFIED_AUTO_VERIFY_PROVIDERS,
  isDirectUpiEnabled,
  getDirectUpiEnv,
  isDirectUpiAutoVerifyRequested,
  isDirectUpiAutoVerifyEnabled,
  getDirectUpiExpiryMinutes,
  getDirectUpiConfig,
  isValidVpa,
  isDirectUpiConfigured,
  assertDirectUpiSandboxDbIsolation,
  buildNpciUpiUri,
  verifyDirectUpiWebhookSignature,
  verifyDirectUpiWithProvider,
  isValidUtr,
};
