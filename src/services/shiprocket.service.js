const axios = require('axios');
const mongoose = require('mongoose');
const { ProductModel } = require('../models/product');

const SHIPROCKET_PROD_BASE_URL = 'https://apiv2.shiprocket.in/v1/external';
const SHIPROCKET_VALID_ENVS = new Set(['production', 'sandbox']);

let cachedToken = null;
let tokenExpiresAt = 0;
let inflightTokenPromise = null;

function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at <= 1) return s;
  return `${s.slice(0, 2)}***${s.slice(at)}`;
}

/**
 * Active Shiprocket environment. SHIPROCKET_ENV=production (default) or
 * sandbox. Sandbox mode is forbidden when NODE_ENV=production so sandbox
 * credentials can never run against the live deployment.
 */
function getShiprocketEnv() {
  const raw = String(process.env.SHIPROCKET_ENV || 'production').trim().toLowerCase() || 'production';
  if (!SHIPROCKET_VALID_ENVS.has(raw)) {
    const err = new Error(`Invalid SHIPROCKET_ENV "${raw}" — must be "production" or "sandbox"`);
    err.code = 'SHIPROCKET_BAD_ENV';
    throw err;
  }
  if (raw === 'sandbox' && String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    const err = new Error('SHIPROCKET_ENV=sandbox is forbidden when NODE_ENV=production');
    err.code = 'SHIPROCKET_SANDBOX_IN_PROD';
    throw err;
  }
  if (raw === 'sandbox' && !sandboxDbWarned) {
    sandboxDbWarned = true;
    console.warn(
      '[Shiprocket] SANDBOX MODE ACTIVE — all outbound calls go to the sandbox endpoint only. ' +
      'Ensure MONGODB_URI points at a NON-production database; sandbox shipment records are stamped environment=sandbox.',
    );
  }
  return raw;
}

/**
 * Credentials are strictly partitioned per environment — production and
 * sandbox credentials are never mixed and there is no fallback between them.
 */
function getShiprocketCredentials() {
  if (getShiprocketEnv() === 'sandbox') {
    return {
      email: String(process.env.SHIPROCKET_SANDBOX_EMAIL || '').trim(),
      password: String(process.env.SHIPROCKET_SANDBOX_PASSWORD || ''),
      env: 'sandbox',
    };
  }
  return {
    email: String(process.env.SHIPROCKET_EMAIL || '').trim(),
    password: String(process.env.SHIPROCKET_PASSWORD || ''),
    env: 'production',
  };
}

let sandboxDbWarned = false;

function getShiprocketBaseUrl() {
  if (getShiprocketEnv() === 'sandbox') {
    // Dashboard-confirmed sandbox hostname is api-sandbox.shiprocket.in, but
    // Shiprocket instructs API testing through its built-in playground only
    // and has NOT published/authorized an external sandbox API path. We
    // therefore FAIL CLOSED: no verified SHIPROCKET_SANDBOX_BASE_URL means
    // no sandbox request is ever sent — and under no circumstance do we fall
    // back to the production host.
    const override = String(process.env.SHIPROCKET_SANDBOX_BASE_URL || '').trim().replace(/\/+$/, '');
    if (!override) {
      const err = new Error(
        'SHIPROCKET_SANDBOX_BASE_URL is not configured. The external sandbox API endpoint is not verified/authorized — sandbox calls are disabled. Test via the Shiprocket dashboard playground or set a support-confirmed base URL.',
      );
      err.statusCode = 503;
      err.code = 'SHIPROCKET_SANDBOX_ENDPOINT_UNVERIFIED';
      throw err;
    }
    // Hard guard: a sandbox base URL must never resolve to production.
    if (/apiv2\.shiprocket\.in/i.test(override)) {
      const err = new Error('SHIPROCKET_SANDBOX_BASE_URL points at the production Shiprocket host — refused');
      err.statusCode = 500;
      err.code = 'SHIPROCKET_SANDBOX_IS_PROD';
      throw err;
    }
    return override;
  }
  return SHIPROCKET_PROD_BASE_URL;
}

function isShiprocketConfigured() {
  const { email, password } = getShiprocketCredentials();
  return Boolean(email && password);
}

// ============ Sandbox database isolation (fail-closed) ============

/**
 * Dedicated MongoDB connection for sandbox mode. SHIPROCKET_SANDBOX_MONGODB_URI
 * is REQUIRED when SHIPROCKET_ENV=sandbox — the sandbox backend instance
 * connects with this URI INSTEAD of MONGODB_URI, so sandbox shipment IDs,
 * webhook events and background jobs can never touch production records.
 * The database user behind this URI should be a restricted user with no
 * permissions on the production database (owner action — Atlas).
 */
function getSandboxMongoUri() {
  return String(process.env.SHIPROCKET_SANDBOX_MONGODB_URI || '').trim();
}

function mongoDbNameFromUri(uri) {
  try {
    const s = String(uri || '').trim();
    const m = s.match(/\/([^/?]+)(?:\?|$)/);
    return m ? decodeURIComponent(m[1]) : '';
  } catch (_e) {
    return '';
  }
}

/**
 * True when the live mongoose connection is pointed at a dedicated sandbox
 * database — i.e. the connected db name matches the database named in
 * SHIPROCKET_SANDBOX_MONGODB_URI or PHONEPE_SANDBOX_MONGODB_URI. Used to
 * suppress production side effects (live Shiprocket API calls, customer
 * emails/SMS) on sandbox backend instances. Returns false when mongoose is
 * not connected or no sandbox URI is configured.
 */
function isRunningOnDedicatedSandboxDb() {
  if (mongoose.connection.readyState !== 1) return false;
  const connected = String(mongoose.connection.db?.databaseName || '');
  if (!connected || !/sandbox|test/i.test(connected)) return false;
  const candidates = [
    getSandboxMongoUri(),
    String(process.env.PHONEPE_SANDBOX_MONGODB_URI || '').trim(),
  ];
  return candidates.some((uri) => {
    const name = mongoDbNameFromUri(uri);
    return !!name && name === connected;
  });
}

/**
 * Sandbox backend instances must never trigger real production Shiprocket
 * API calls — throw before any outbound request (including token fetch).
 */
function assertProdShiprocketAllowedOnThisInstance() {
  if (getShiprocketEnv() === 'production' && isRunningOnDedicatedSandboxDb()) {
    const err = new Error(
      'Shiprocket production API is disabled: this instance is connected to a dedicated sandbox database',
    );
    err.statusCode = 503;
    err.code = 'SHIPROCKET_SANDBOX_INSTANCE';
    throw err;
  }
}

/**
 * Fail-closed sandbox DB isolation check. No-op outside sandbox mode.
 * Throws SHIPROCKET_SANDBOX_DB_ISOLATION when:
 *  - SHIPROCKET_SANDBOX_MONGODB_URI is missing or identical to MONGODB_URI
 *  - the sandbox database name is not recognizably non-production
 *    (must contain "sandbox" or "test" when a name is present)
 *  - the live mongoose connection is to a different/non-sandbox database
 */
function assertSandboxDbIsolation() {
  if (getShiprocketEnv() !== 'sandbox') return { ok: true };

  const problems = [];
  const sandboxUri = getSandboxMongoUri();
  const prodUri = String(process.env.MONGODB_URI || '').trim();

  if (!sandboxUri) {
    problems.push('SHIPROCKET_SANDBOX_MONGODB_URI is not set');
  } else {
    if (prodUri && sandboxUri === prodUri) {
      problems.push('sandbox URI is identical to MONGODB_URI');
    }
    const expectedDb = mongoDbNameFromUri(sandboxUri);
    if (expectedDb && !/sandbox|test/i.test(expectedDb)) {
      problems.push(`sandbox database "${expectedDb}" must contain "sandbox" or "test"`);
    }
    if (mongoose.connection.readyState === 1) {
      const connected = String(mongoose.connection.db?.databaseName || '');
      if (connected) {
        if (expectedDb && connected !== expectedDb) {
          problems.push(`connected database "${connected}" does not match sandbox URI database "${expectedDb}"`);
        }
        if (!/sandbox|test/i.test(connected)) {
          problems.push(`connected database "${connected}" is not a sandbox/test database`);
        }
      }
    }
  }

  if (problems.length) {
    const err = new Error(`Sandbox database isolation failed: ${problems.join('; ')}`);
    err.statusCode = 503;
    err.code = 'SHIPROCKET_SANDBOX_DB_ISOLATION';
    throw err;
  }
  return { ok: true };
}

/**
 * Master enablement switch. SHIPROCKET_ENABLED=false disables every live
 * Shiprocket operation (cron sync, admin actions). Webhooks are inbound and
 * are unaffected. Default: enabled when credentials are configured.
 */
function isShiprocketEnabled() {
  if (String(process.env.SHIPROCKET_ENABLED || '').trim().toLowerCase() === 'false') return false;
  return isShiprocketConfigured();
}

/**
 * Automatic shipment creation on order creation (COD + prepaid verify).
 * Default FALSE for safe manual-fulfillment rollout — an admin must
 * explicitly create the shipment. Set SHIPROCKET_AUTO_CREATE_SHIPMENT=true
 * to restore automatic dispatch.
 */
function isAutoShipmentCreationEnabled() {
  return String(process.env.SHIPROCKET_AUTO_CREATE_SHIPMENT || 'false').trim().toLowerCase() === 'true';
}

function isAutoAwbAssignmentEnabled() {
  return String(process.env.SHIPROCKET_AUTO_ASSIGN_AWB || 'false').trim().toLowerCase() !== 'false';
}

function isAutoPickupEnabled() {
  return String(process.env.SHIPROCKET_AUTO_PICKUP || 'false').trim().toLowerCase() !== 'false';
}

function getTokenTtlMs() {
  const raw = Number(process.env.SHIPROCKET_TOKEN_TTL_MS);
  // Shiprocket token is valid for ~10 days; we keep a shorter TTL for safety.
  return Number.isFinite(raw) && raw > 0 ? raw : 8 * 60 * 60 * 1000; // 8 hours
}

function invalidateToken() {
  cachedToken = null;
  tokenExpiresAt = 0;
  inflightTokenPromise = null;
}

async function loginAndGetToken() {
  assertProdShiprocketAllowedOnThisInstance();
  if (!isShiprocketConfigured()) {
    const err = new Error('Shiprocket is not configured (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD missing)');
    err.statusCode = 503;
    err.code = 'SHIPROCKET_NOT_CONFIGURED';
    throw err;
  }
  const { email, password } = getShiprocketCredentials();
  if (!email || !password) {
    const err = new Error('Shiprocket is not configured (credentials missing for the active SHIPROCKET_ENV)');
    err.statusCode = 503;
    err.code = 'SHIPROCKET_NOT_CONFIGURED';
    throw err;
  }

  const url = `${getShiprocketBaseUrl()}/auth/login`;
  let res;
  try {
    res = await axios.post(url, { email, password }, { timeout: 30_000 });
  } catch (e) {
    const status = e?.response?.status;
    const data = e?.response?.data;
    // Never log the password or the Authorization header; mask the email.
    console.error('[Shiprocket] Login failed', {
      email: maskEmail(email),
      status,
      data,
    });
    const err = new Error('Shiprocket authentication failed');
    err.statusCode = status === 401 || status === 403 ? 502 : 503;
    err.code = 'SHIPROCKET_AUTH_FAILED';
    err.cause = e;
    throw err;
  }

  const token = res?.data?.token;
  if (!token) {
    const err = new Error('Shiprocket login did not return token');
    err.statusCode = 502;
    err.code = 'SHIPROCKET_AUTH_FAILED';
    throw err;
  }

  console.log('[Shiprocket] Login success', {
    email: maskEmail(email),
    tokenReceived: true,
  });

  cachedToken = token;
  tokenExpiresAt = Date.now() + getTokenTtlMs();

  return token;
}

async function getShiprocketToken() {
  const now = Date.now();
  if (cachedToken && tokenExpiresAt && now < tokenExpiresAt - 60_000) {
    return cachedToken;
  }

  if (inflightTokenPromise) return inflightTokenPromise;

  inflightTokenPromise = (async () => {
    try {
      return await loginAndGetToken();
    } finally {
      inflightTokenPromise = null;
    }
  })();

  return inflightTokenPromise;
}

function isAuthError(err) {
  const status = err?.response?.status;
  return status === 401 || status === 403;
}

async function shiprocketRequest(config, { retryOnAuth = true } = {}) {
  assertProdShiprocketAllowedOnThisInstance();
  const token = await getShiprocketToken();

  try {
    return await axios({
      timeout: 30_000,
      ...config,
      headers: {
        ...(config.headers || {}),
        Authorization: `Bearer ${token}`,
      },
    });
  } catch (err) {
    if (retryOnAuth && isAuthError(err)) {
      console.warn('[Shiprocket] Auth error, invalidating token and retrying once', {
        status: err?.response?.status,
        url: config?.url,
        method: config?.method,
      });
      invalidateToken();
      const freshToken = await getShiprocketToken();
      return await axios({
        timeout: 30_000,
        ...config,
        headers: {
          ...(config.headers || {}),
          Authorization: `Bearer ${freshToken}`,
        },
      });
    }
    throw err;
  }
}

// ============ Package / shipment inputs ============

function normalizePincode(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length === 6 ? digits : '';
}

function getPickupPincode() {
  const env = getShiprocketEnv();
  const raw = env === 'sandbox'
    ? (process.env.SHIPROCKET_SANDBOX_PICKUP_PINCODE || process.env.SHIPROCKET_PICKUP_PINCODE || '')
    : (process.env.SHIPROCKET_PICKUP_PINCODE || '');
  return normalizePincode(raw);
}

function getPickupLocation() {
  const env = getShiprocketEnv();
  const raw = env === 'sandbox'
    ? (process.env.SHIPROCKET_SANDBOX_PICKUP_LOCATION || process.env.SHIPROCKET_PICKUP_LOCATION || '')
    : (process.env.SHIPROCKET_PICKUP_LOCATION || '');
  return String(raw || '').trim();
}

/**
 * Computes package weight (kg) and dimensions (cm) for an order.
 *
 * Data policy (fail-closed):
 *  - If ALL FOUR SHIPROCKET_PKG_* env vars are set to positive finite values,
 *    they are treated as a verified packed-parcel specification for the whole
 *    order and per-item product data is not required.
 *  - Otherwise EVERY order item must resolve to a product record with a
 *    positive finite weight and positive finite length/width/height, and every
 *    item must have a positive integer quantity. Any gap -> HTTP 422
 *    SHIPMENT_PACKAGE_INCOMPLETE. Partial data is never silently accepted and
 *    no business defaults are invented.
 *
 * Packing strategy (documented, conservative):
 *  - Weight = sum(quantity_i * unit_weight_i).
 *  - Parcel dimensions = per-axis sum of unit dimensions
 *    (length = Σ qty*l_i, breadth = Σ qty*b_i, height = Σ qty*h_i).
 *    This is a worst-case linear-packing bound: it is guaranteed large enough
 *    to contain every unit regardless of arrangement, and may overestimate
 *    versus real nesting. For high-volume SKUs whose true packed parcel is
 *    known, set all four SHIPROCKET_PKG_* vars to the verified parcel spec.
 */
async function buildPackageInfo(order) {
  const declaredValue = Math.max(1, Number(order?.total || 0) || 0);
  const items = Array.isArray(order?.items) ? order.items : [];

  const finitePositive = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  // Verified packed-parcel override — all four values must be present;
  // a partial env spec is ignored rather than mixed with product data.
  const envWeight = finitePositive(process.env.SHIPROCKET_PKG_WEIGHT);
  const envLength = finitePositive(process.env.SHIPROCKET_PKG_LENGTH);
  const envBreadth = finitePositive(process.env.SHIPROCKET_PKG_BREADTH);
  const envHeight = finitePositive(process.env.SHIPROCKET_PKG_HEIGHT);
  const envPackedComplete = envWeight > 0 && envLength > 0 && envBreadth > 0 && envHeight > 0;

  if (envPackedComplete) {
    return {
      weight: envWeight,
      length: envLength,
      breadth: envBreadth,
      height: envHeight,
      declaredValue,
      packedFromEnv: true,
    };
  }

  const fail = (missing) => {
    const err = new Error(
      `Cannot determine package data for order ${order?.orderNumber || ''}: ${missing.summary}. ` +
      'Configure product weight/dimensions or a complete SHIPROCKET_PKG_* packed-parcel spec.',
    );
    err.statusCode = 422;
    err.code = 'SHIPMENT_PACKAGE_INCOMPLETE';
    err.missing = missing;
    throw err;
  };

  if (!items.length) {
    fail({ summary: 'order has no items', missingProducts: [], invalidQuantities: [], missingWeight: [], missingDimensions: [] });
  }

  const productIds = items
    .map((it) => String(it?.productId || '').trim())
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const products = productIds.length
    ? await ProductModel.find({ _id: { $in: productIds } })
        .select('sku name weight dimensions')
        .lean()
    : [];
  const productById = new Map(products.map((p) => [String(p._id), p]));

  const missingProducts = [];
  const invalidQuantities = [];
  const missingWeight = [];
  const missingDimensions = [];

  let totalWeightKg = 0;
  let parcelLength = 0;
  let parcelBreadth = 0;
  let parcelHeight = 0;

  for (const it of items) {
    const pid = String(it?.productId || '').trim();
    const p = productById.get(pid);
    const label = String(p?.sku || p?.name || it?.name || pid || 'unknown');

    // Quantity must be a positive integer — no silent coercion.
    const qty = Number(it?.quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      invalidQuantities.push({ item: label, quantity: it?.quantity });
      continue;
    }

    if (!p) {
      missingProducts.push(label);
      continue;
    }

    const w = Number(p?.weight);
    if (!(Number.isFinite(w) && w > 0)) {
      missingWeight.push(label);
      continue;
    }

    const d = p?.dimensions || {};
    const l = Number(d?.length);
    const b = Number(d?.width ?? d?.breadth);
    const h = Number(d?.height);
    const dimsOk = [l, b, h].every((v) => Number.isFinite(v) && v > 0);
    if (!dimsOk) {
      missingDimensions.push(label);
      continue;
    }

    totalWeightKg += w * qty;
    parcelLength += l * qty;
    parcelBreadth += b * qty;
    parcelHeight += h * qty;
  }

  const anyMissing =
    missingProducts.length || invalidQuantities.length || missingWeight.length || missingDimensions.length;
  if (anyMissing) {
    const parts = [];
    if (missingProducts.length) parts.push(`${missingProducts.length} product(s) not found`);
    if (invalidQuantities.length) parts.push(`${invalidQuantities.length} invalid quantitie(s)`);
    if (missingWeight.length) parts.push(`${missingWeight.length} missing weight`);
    if (missingDimensions.length) parts.push(`${missingDimensions.length} missing dimensions`);
    console.warn('[Shiprocket] Incomplete package data:', {
      order: order?.orderNumber,
      missingProducts: [...new Set(missingProducts)],
      invalidQuantities,
      missingWeight: [...new Set(missingWeight)],
      missingDimensions: [...new Set(missingDimensions)],
    });
    fail({
      summary: parts.join(', '),
      missingProducts: [...new Set(missingProducts)],
      invalidQuantities,
      missingWeight: [...new Set(missingWeight)],
      missingDimensions: [...new Set(missingDimensions)],
    });
  }

  return {
    weight: totalWeightKg,
    length: parcelLength,
    breadth: parcelBreadth,
    height: parcelHeight,
    declaredValue,
  };
}

function buildOrderItemsFromOrder(order) {
  const items = Array.isArray(order?.items) ? order.items : [];

  return items.map((item, idx) => {
    const name = String(item?.name || '').trim();
    const skuCandidate =
      String(item?.sku || '').trim()
      || String(item?.productId || '').trim()
      || String(item?.product || '').trim()
      || String(item?.product?._id || '').trim()
      || String(item?._id || '').trim();

    const sku = skuCandidate || `SKU-${idx + 1}`;

    return {
      name: name || `Item-${idx + 1}`,
      sku,
      units: Number(item?.quantity || 1),
      selling_price: Math.max(1, Number(item?.price || 0)), // Shiprocket requires min 1
      discount: Number(item?.discount || 0),
      tax: Number(item?.tax || 0),
      hsn: Number(item?.hsn || 0),
    };
  });
}

function buildAdhocOrderPayloadFromOrder(order, { paymentMethod, packageInfo } = {}) {
  const pickupLocation = getPickupLocation();
  if (!pickupLocation) {
    const err = new Error('SHIPROCKET_PICKUP_LOCATION is not configured');
    err.statusCode = 503;
    err.code = 'SHIPROCKET_NOT_CONFIGURED';
    throw err;
  }

  const orderDate = new Date().toISOString().split('T')[0];
  const customerName = String(order?.customer?.name || '');
  const address = order?.address || {};

  const rawPincode = String(address?.postalCode || address?.pincode || '').trim();
  const validPincode = normalizePincode(rawPincode);
  if (!validPincode) {
    const err = new Error(`Invalid delivery pincode "${rawPincode}" for order ${order?.orderNumber || ''}`);
    err.statusCode = 422;
    err.code = 'INVALID_PINCODE';
    throw err;
  }

  const pkg = packageInfo || {};

  const payload = {
    order_id: String(order?.orderNumber || ''),
    order_date: orderDate,
    pickup_location: pickupLocation,
    channel_id: '',
    comment: `Order ${String(order?.orderNumber || '')}`,

    billing_customer_name: customerName,
    billing_last_name: '',
    billing_address: String(address?.line1 || ''),
    billing_address_2: String(address?.line2 || ''),
    billing_city: String(address?.city || ''),
    billing_state: String(address?.state || ''),
    billing_pincode: validPincode,
    billing_country: String(address?.country || 'India'),
    billing_email: String(order?.customer?.email || ''),
    billing_phone: String(order?.customer?.phone || ''),

    shipping_is_billing: true,

    order_items: buildOrderItemsFromOrder(order),

    payment_method: paymentMethod, // 'Prepaid' | 'COD'
    cod_amount: paymentMethod === 'COD' ? Number(order?.total || 0) : 0,
    shipping_charges: Number(order?.shipping || 0),
    giftwrap_charges: paymentMethod === 'COD' ? Number(order?.codCharge || 0) : 0,
    transaction_charges: Number(order?.tax || 0),
    total_discount: 0,
    sub_total: Number(order?.subtotal || 0),

    length: Number(pkg.length),
    breadth: Number(pkg.breadth),
    height: Number(pkg.height),
    weight: Number(pkg.weight),
  };

  return payload;
}

// ============ API endpoints ============

async function createAdhocOrder(payload) {
  const url = `${getShiprocketBaseUrl()}/orders/create/adhoc`;
  const res = await shiprocketRequest({ method: 'POST', url, data: payload });
  return res.data;
}

async function createReturnOrder(payload) {
  const url = `${getShiprocketBaseUrl()}/orders/create/return`;
  const res = await shiprocketRequest({ method: 'POST', url, data: payload });
  return res.data;
}

async function generateAwb({ shipmentId, courierId }) {
  const url = `${getShiprocketBaseUrl()}/courier/assign/awb`;
  const res = await shiprocketRequest({
    method: 'POST',
    url,
    data: {
      shipment_id: Number(shipmentId),
      courier_id: Number(courierId),
    },
  });
  return res.data;
}

async function schedulePickup({ shipmentId }) {
  const url = `${getShiprocketBaseUrl()}/courier/generate/pickup`;
  const res = await shiprocketRequest({
    method: 'POST',
    url,
    data: {
      shipment_id: [Number(shipmentId)],
    },
  });
  return res.data;
}

async function generateLabel({ shipmentId }) {
  const url = `${getShiprocketBaseUrl()}/courier/generate/label`;
  const res = await shiprocketRequest({
    method: 'POST',
    url,
    data: { shipment_id: [Number(shipmentId)] },
  });
  return res.data;
}

async function generateManifest({ shipmentId }) {
  const url = `${getShiprocketBaseUrl()}/manifests/generate`;
  const res = await shiprocketRequest({
    method: 'POST',
    url,
    data: { shipment_id: [Number(shipmentId)] },
  });
  return res.data;
}

async function printManifest({ orderIds }) {
  const ids = (Array.isArray(orderIds) ? orderIds : [orderIds])
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) {
    const err = new Error('No Shiprocket order ids for manifest');
    err.statusCode = 400;
    throw err;
  }
  const url = `${getShiprocketBaseUrl()}/manifests/print`;
  const res = await shiprocketRequest({
    method: 'POST',
    url,
    data: { order_id: ids },
  });
  return res.data;
}

/**
 * Cancel shipments by AWB — official endpoint
 * POST /orders/cancel/shipment/awbs { awbs: [...] }
 */
async function cancelShipmentsByAwb({ awbs }) {
  const list = (Array.isArray(awbs) ? awbs : [awbs])
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (!list.length) {
    const err = new Error('No AWB numbers to cancel');
    err.statusCode = 400;
    throw err;
  }
  const url = `${getShiprocketBaseUrl()}/orders/cancel/shipment/awbs`;
  const res = await shiprocketRequest({ method: 'POST', url, data: { awbs: list } });
  return res.data;
}

async function getServiceability({ pickupPincode, deliveryPincode, weight, cod, length, breadth, height, declaredValue }) {
  const params = new URLSearchParams();
  params.set('pickup_postcode', String(pickupPincode));
  params.set('delivery_postcode', String(deliveryPincode));
  if (cod === true || cod === 1) params.set('cod', '1');
  else params.set('cod', '0');
  if (Number(weight) > 0) params.set('weight', String(weight));
  if (Number(length) > 0) params.set('length', String(length));
  if (Number(breadth) > 0) params.set('breadth', String(breadth));
  if (Number(height) > 0) params.set('height', String(height));
  if (Number(declaredValue) > 0) params.set('declared_value', String(declaredValue));

  const url = `${getShiprocketBaseUrl()}/courier/serviceability/?${params.toString()}`;
  const res = await shiprocketRequest({ method: 'GET', url });
  return res.data;
}

async function getShiprocketOrderDetails(orderId) {
  const url = `${getShiprocketBaseUrl()}/orders/show/${encodeURIComponent(String(orderId || ''))}`;
  const res = await shiprocketRequest({ method: 'GET', url });
  return res.data;
}

async function getShiprocketOrders(page = 0, limit = 100) {
  const url = `${getShiprocketBaseUrl()}/orders?page=${page}&limit=${limit}`;
  const res = await shiprocketRequest({ method: 'GET', url });
  return res.data;
}

/**
 * Find Shiprocket orders by our stable internal reference. The adhoc payload
 * sends `order_id = orderNumber`, which Shiprocket stores as
 * `channel_order_id`. Used to reconcile ambiguous creation attempts (crash /
 * timeout after the provider accepted the order) BEFORE creating a new one.
 *
 * @returns {Promise<Array<object>>} matching Shiprocket order objects
 */
async function findOrdersByChannelOrderId(channelOrderId) {
  const ref = String(channelOrderId || '').trim();
  if (!ref) return [];
  const url = `${getShiprocketBaseUrl()}/orders?search=${encodeURIComponent(ref)}&per_page=20`;
  const res = await shiprocketRequest({ method: 'GET', url });
  const payload = res?.data;
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.orders)
        ? payload.orders
        : [];
  return list.filter((o) => String(o?.channel_order_id || '') === ref);
}

async function trackByAwb(awb) {
  const url = `${getShiprocketBaseUrl()}/courier/track/awb/${encodeURIComponent(String(awb || ''))}`;
  const res = await shiprocketRequest({ method: 'GET', url });
  return res.data;
}

async function trackByShipment(shipmentId) {
  const url = `${getShiprocketBaseUrl()}/courier/track/shipment/${encodeURIComponent(String(shipmentId || ''))}`;
  const res = await shiprocketRequest({ method: 'GET', url });
  return res.data;
}

// ============ Higher level helpers ============

function extractAwbInfo(orderDetails) {
  const shipments = orderDetails?.shipments || orderDetails?.data?.shipments || [];
  const firstShipment = shipments[0] || {};
  return {
    awbNumber: firstShipment?.awb_code || orderDetails?.awb_code || orderDetails?.data?.awb_code || null,
    courierName: firstShipment?.courier_name || orderDetails?.courier_name || orderDetails?.data?.courier_name || null,
    trackingUrl: firstShipment?.tracking_url || orderDetails?.tracking_url || orderDetails?.data?.tracking_url || null,
    shipmentId: firstShipment?.shipment_id || orderDetails?.shipment_id || orderDetails?.data?.shipment_id || null,
  };
}

async function syncShipmentAwbFromShiprocket(shipment) {
  try {
    if (!shipment?.shiprocketOrderId) {
      throw new Error('No Shiprocket order ID found');
    }

    const orderDetails = await getShiprocketOrderDetails(shipment.shiprocketOrderId);
    const info = extractAwbInfo(orderDetails);
    let { awbNumber, courierName, trackingUrl } = info;
    const shipmentId = info.shipmentId || shipment.shiprocketShipmentId;

    // If no AWB found but we have a shipment id, try to generate one —
    // only when automatic AWB assignment is enabled; manual mode requires
    // an explicit admin assign-awb action.
    if (!awbNumber && shipmentId && isAutoAwbAssignmentEnabled()) {
      const courierId = Number(process.env.SHIPROCKET_DEFAULT_COURIER_ID);
      if (Number.isFinite(courierId) && courierId > 0) {
        try {
          const awbRes = await generateAwb({ shipmentId, courierId });
          if (awbRes?.awb_code) {
            awbNumber = awbRes.awb_code;
            courierName = awbRes.courier_name || courierName;
          } else if (awbRes?.response?.awb_code) {
            awbNumber = awbRes.response.awb_code;
            courierName = awbRes.response.courier_name || courierName;
          }
        } catch (awbError) {
          console.error('[Shiprocket] AWB generation failed:', awbError?.response?.data || awbError.message);
        }
      }
    }

    if (!awbNumber) {
      throw new Error('No AWB found in Shiprocket response and failed to generate');
    }

    return { awbNumber, courierName, trackingUrl };
  } catch (error) {
    console.error('[Shiprocket] Failed to sync AWB:', error?.response?.data || error.message);
    throw error;
  }
}

async function cancelShiprocketOrders({ ids }) {
  const list = Array.isArray(ids) ? ids : [];
  const clean = list.map((v) => String(v || '').trim()).filter(Boolean);
  if (!clean.length) {
    const err = new Error('No Shiprocket order ids to cancel');
    err.statusCode = 400;
    throw err;
  }

  const url = `${getShiprocketBaseUrl()}/orders/cancel`;
  const res = await shiprocketRequest({
    method: 'POST',
    url,
    data: { ids: clean },
  });
  return res.data;
}

/**
 * Create (or reuse) a Shiprocket shipment for an internal order.
 *
 * Options:
 *  - paymentMethod: 'Prepaid' | 'COD'
 *  - courierId: force a specific courier for AWB assignment
 *  - autoAssignAwb: assign AWB automatically after order creation (default per env)
 *  - schedulePickup: schedule pickup after AWB assignment (default per env)
 */
async function createShipmentForOrder(order, { paymentMethod, courierId, autoAssignAwb, schedulePickup: doPickup } = {}) {
  try {
    const packageInfo = await buildPackageInfo(order);
    const payload = buildAdhocOrderPayloadFromOrder(order, { paymentMethod, packageInfo });
    const result = await createAdhocOrder(payload);

    const shouldAutoAwb = autoAssignAwb ?? isAutoAwbAssignmentEnabled();
    const shouldPickup = doPickup ?? isAutoPickupEnabled();

    const effectiveCourierId = Number.isFinite(Number(courierId)) && Number(courierId) > 0
      ? Number(courierId)
      : Number(process.env.SHIPROCKET_DEFAULT_COURIER_ID);

    // Assign AWB if not already returned by order creation.
    if (shouldAutoAwb && !result?.awb_code && result?.shipment_id && Number.isFinite(effectiveCourierId) && effectiveCourierId > 0) {
      try {
        const awbRes = await generateAwb({ shipmentId: result.shipment_id, courierId: effectiveCourierId });
        if (awbRes?.awb_code) {
          result.awb_code = awbRes.awb_code;
          result.courier_name = awbRes.courier_name || result.courier_name;
        } else if (awbRes?.response?.awb_code) {
          result.awb_code = awbRes.response.awb_code;
          result.courier_name = awbRes.response.courier_name || result.courier_name;
        }
      } catch (awbError) {
        console.error('[Shiprocket] AWB generation failed:', awbError?.response?.data || awbError.message);
      }
    }

    // Schedule pickup only when an AWB exists.
    if (shouldPickup && result?.shipment_id && result?.awb_code) {
      try {
        await schedulePickup({ shipmentId: result.shipment_id });
      } catch (e) {
        console.error('[Shiprocket] Pickup scheduling failed:', e?.response?.data || e.message);
      }
    }

    return result;
  } catch (e) {
    if (e?.code === 'SHIPMENT_PACKAGE_INCOMPLETE' || e?.code === 'INVALID_PINCODE' || e?.code === 'SHIPROCKET_NOT_CONFIGURED') {
      throw e;
    }
    const data = e?.response?.data;
    console.error('[Shiprocket] Create shipment failed:', data || e.message);
    const msg = data?.message || data?.error || e.message || 'Shiprocket error';
    const err = new Error(msg);
    err.statusCode = e?.response?.status || e?.statusCode || 500;
    err.raw = data;
    throw err;
  }
}

module.exports = {
  getShiprocketToken,
  getShiprocketEnv,
  getShiprocketBaseUrl,
  getShiprocketCredentials,
  getSandboxMongoUri,
  assertSandboxDbIsolation,
  isRunningOnDedicatedSandboxDb,
  assertProdShiprocketAllowedOnThisInstance,
  isShiprocketConfigured,
  isShiprocketEnabled,
  isAutoShipmentCreationEnabled,
  isAutoAwbAssignmentEnabled,
  isAutoPickupEnabled,
  invalidateToken,
  shiprocketRequest,
  createAdhocOrder,
  createReturnOrder,
  generateAwb,
  schedulePickup,
  generateLabel,
  generateManifest,
  printManifest,
  cancelShipmentsByAwb,
  getServiceability,
  getPickupPincode,
  getPickupLocation,
  normalizePincode,
  buildPackageInfo,
  getShiprocketOrderDetails,
  getShiprocketOrders,
  findOrdersByChannelOrderId,
  trackByAwb,
  trackByShipment,
  extractAwbInfo,
  syncShipmentAwbFromShiprocket,
  cancelShiprocketOrders,
  buildOrderItemsFromOrder,
  buildAdhocOrderPayloadFromOrder,
  createShipmentForOrder,
};
