/**
 * verify-shiprocket-production.js — Controlled, read-only production
 * connectivity verification for the GlowAlchemy Shiprocket integration.
 *
 * WHAT IT DOES (GETs + login only — no charges, no writes):
 *   1. Authenticates against the PRODUCTION Shiprocket API
 *      (https://apiv2.shiprocket.in/v1/external).
 *   2. Lists pickup locations (GET /settings/company/pickup) and verifies the
 *      configured SHIPROCKET_PICKUP_LOCATION ("Home") exists, is usable and
 *      matches SHIPROCKET_PICKUP_PINCODE.
 *   3. Runs courier serviceability (GET /courier/serviceability) from the
 *      configured pickup pincode to an explicitly supplied test destination
 *      with an explicitly supplied package — prints courier options, rates
 *      and delivery estimates.
 *
 * WHAT IT NEVER DOES:
 *   - No order creation, AWB assignment, pickup scheduling, cancellation or
 *     label/manifest generation.
 *   - No database access at all (does not even require MONGODB_URI).
 *   - Does not print tokens, passwords, emails or any secrets.
 *   - Does not enable automatic fulfillment — respects existing env flags.
 *
 * USAGE (run manually on the server, e.g. inside the backend container or
 * host with backend/.env present):
 *
 *   cd /opt/glowalchemy/backend
 *   node scripts/verify-shiprocket-production.js \
 *     --delivery-pincode=395006 \
 *     --weight=0.5 --length=10 --breadth=10 --height=5 \
 *     [--declared-value=499] [--cod=0|1]
 *
 *   --delivery-pincode   REQUIRED — 6-digit test destination pincode
 *   --weight             REQUIRED — package weight in kg
 *   --length/--breadth/--height   package dims in cm (optional but recommended)
 *   --declared-value     order value in INR (optional, default 499)
 *   --cod                1 = check COD serviceability, 0 = prepaid (default 0)
 *   --json               print raw courier payload instead of summary
 *
 * Exit code 0 = all checks passed; 1 = a check failed.
 */

require('dotenv').config();
const axios = require('axios');
const {
  getShiprocketEnv,
  getShiprocketBaseUrl,
  getShiprocketCredentials,
  getPickupLocation,
  getPickupPincode,
  normalizePincode,
  shiprocketRequest,
} = require('../src/services/shiprocket.service');

const PROD_HOST = 'apiv2.shiprocket.in';

// Exact production endpoint check: must be HTTPS on the exact production
// hostname — substring matches (e.g. evil-apiv2.shiprocket.in.example.com)
// are rejected.
function isExactProdUrl(urlString) {
  try {
    const u = new URL(String(urlString || ''));
    return u.protocol === 'https:' && u.hostname === PROD_HOST;
  } catch (_e) {
    return false;
  }
}

function arg(name, fallback = null) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1];
  }
  return fallback;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at <= 1) return '<set>';
  return `${s.slice(0, 2)}***${s.slice(at)}`;
}

const results = [];
function report(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  console.log('=== GlowAlchemy Shiprocket PRODUCTION verification (read-only) ===\n');

  // ---- 0. Environment guards ------------------------------------------------
  let env;
  try {
    env = getShiprocketEnv();
    report('SHIPROCKET_ENV resolves to production', env === 'production', `env=${env}`);
  } catch (e) {
    report('SHIPROCKET_ENV resolves to production', false, e.code || e.message);
    return finish(1);
  }
  if (env !== 'production') {
    console.error('This script only verifies PRODUCTION. Set SHIPROCKET_ENV=production.');
    return finish(1);
  }

  const baseUrl = getShiprocketBaseUrl();
  const isProd = isExactProdUrl(baseUrl);
  report('Base URL is exact HTTPS production endpoint', isProd, baseUrl.replace(/\/v1\/external.*$/, '/v1/external'));
  if (!isProd) return finish(1);

  const creds = getShiprocketCredentials();
  const credsSet = Boolean(creds.email && creds.password);
  report('Production API credentials configured', credsSet, `email=${maskEmail(creds.email)}`);
  if (!credsSet) return finish(1);

  const pickupLocation = getPickupLocation();
  const pickupPincode = getPickupPincode();
  report('Pickup location configured', Boolean(pickupLocation), pickupLocation || 'MISSING');
  report('Pickup pincode configured (6-digit)', Boolean(pickupPincode), pickupPincode ? `${pickupPincode.slice(0, 3)}***` : 'MISSING');

  const deliveryPincode = normalizePincode(arg('delivery-pincode', ''));
  const weight = Number(arg('weight', ''));
  const length = Number(arg('length', '0')) || 0;
  const breadth = Number(arg('breadth', '0')) || 0;
  const height = Number(arg('height', '0')) || 0;
  const declaredValue = Number(arg('declared-value', '499')) || 499;
  const cod = String(arg('cod', '0')) === '1' ? 1 : 0;

  report('Test destination pincode supplied', Boolean(deliveryPincode), deliveryPincode || 'missing --delivery-pincode');
  report('Package weight supplied (>0 kg)', Number.isFinite(weight) && weight > 0, `${weight} kg`);
  if (!(deliveryPincode && weight > 0)) return finish(1);

  // ---- 1. Authentication ----------------------------------------------------
  let token;
  try {
    // getShiprocketToken is exercised lazily by shiprocketRequest below; do an
    // explicit auth check by calling the login path once via a harmless GET.
    const probe = await shiprocketRequest({ method: 'GET', url: `${baseUrl}/orders?page=0&limit=1` });
    token = true;
    report('Production API authentication (Bearer token)', true, `HTTP ${probe.status}`);
  } catch (e) {
    report('Production API authentication (Bearer token)', false, `HTTP ${e?.response?.status || ''} ${e?.code || e?.message || ''}`.trim());
    return finish(1);
  }

  // ---- 2. Pickup locations --------------------------------------------------
  let pickupOk = false;
  try {
    const res = await shiprocketRequest({ method: 'GET', url: `${baseUrl}/settings/company/pickup` });
    const addrs = res?.data?.data?.shipping_address || res?.data?.shipping_address || [];
    const list = Array.isArray(addrs) ? addrs : [];
    console.log(`\nPickup locations returned: ${list.length}`);
    for (const a of list) {
      const name = String(a?.pickup_location || a?.name || '');
      const pin = String(a?.pin_code || '');
      const status = Number(a?.status);
      const usable = status === 2 || status === 1 || status === '2' || status === '1' || status === undefined;
      console.log(`  - "${name}" pin=${pin ? pin.slice(0, 3) + '***' : '?'} status=${a?.status ?? '?'} primary=${a?.is_primary_location ?? '?'} rto=${a?.rto_address_id ?? '-'}`);
      if (name.toLowerCase() === String(pickupLocation).toLowerCase()) {
        const pin = normalizePincode(String(a?.pin_code || ''));
        const pinMatch = Boolean(pin) && pin === pickupPincode;
        pickupOk = usable && pinMatch;
        report(
          `Pickup location "${pickupLocation}" usable with matching pincode`,
          pickupOk,
          `status=${a?.status ?? '?'} dashboardPin=${pin ? pin.slice(0, 3) + '***' : 'none'} envPin=${pickupPincode ? pickupPincode.slice(0, 3) + '***' : 'none'} pinMatch=${pinMatch}`,
        );
      }
    }
    if (!list.some((a) => String(a?.pickup_location || a?.name || '').toLowerCase() === String(pickupLocation).toLowerCase())) {
      report(`Pickup location "${pickupLocation}" found in account`, false, 'no matching pickup_location name — check SHIPROCKET_PICKUP_LOCATION vs dashboard nickname');
    }
  } catch (e) {
    report('Pickup location retrieval', false, `HTTP ${e?.response?.status || ''} ${e?.message || ''}`.trim());
  }
  if (!pickupOk) {
    console.log('FAIL: pickup location/pincode not confirmed — fix SHIPROCKET_PICKUP_LOCATION / SHIPROCKET_PICKUP_PINCODE before creating shipments.');
  }

  // ---- 3. Courier serviceability -------------------------------------------
  try {
    const params = new URLSearchParams({
      pickup_postcode: pickupPincode,
      delivery_postcode: deliveryPincode,
      cod: String(cod),
      weight: String(weight),
      declared_value: String(declaredValue),
    });
    if (length > 0) params.set('length', String(length));
    if (breadth > 0) params.set('breadth', String(breadth));
    if (height > 0) params.set('height', String(height));

    const res = await shiprocketRequest({ method: 'GET', url: `${baseUrl}/courier/serviceability/?${params.toString()}` });
    const payload = res?.data;
    const couriers = payload?.data?.available_courier_companies || payload?.available_courier_companies || [];
    const list = Array.isArray(couriers) ? couriers : [];

    console.log(`\nServiceability ${pickupPincode} -> ${deliveryPincode} (cod=${cod}, ${weight}kg, declared ₹${declaredValue}): ${list.length} couriers`);

    if (hasFlag('json')) {
      console.log(JSON.stringify(list, null, 2));
    } else {
      for (const c of list.slice(0, 25)) {
        console.log(
          `  courier_id=${c.courier_company_id}  ${String(c.courier_name || '').padEnd(22)} ` +
          `rate=${c.rate ?? c.freight_charge ?? '?'}  freight=${c.freight_charge ?? '?'}  ` +
          `cod_chg=${c.cod_charges ?? '-'}  cod=${c.cod ?? '-'}  etd=${c.etd || c.estimated_delivery_days || '?'}d  ` +
          `rating=${c.rating ?? '-'}  blocked=${c.blocked ?? '-'}`,
        );
      }
      if (list.length > 25) console.log(`  ... and ${list.length - 25} more (--json for all)`);
    }
    report('Courier serviceability returned data', true, `${list.length} available courier(s)`);

    // Require at least one eligible, unblocked courier for the requested
    // payment mode — a raw courier count alone is not sufficient.
    const eligible = list.filter((c) => isCourierEligible(c, cod));
    report(
      `At least one eligible unblocked courier (${cod === 1 ? 'COD' : 'prepaid'})`,
      eligible.length > 0,
      eligible.length
        ? `${eligible.length} eligible of ${list.length} returned`
        : `NONE eligible — check pickup pincode, package specs, courier activation${cod === 1 ? ' and COD availability' : ''} in dashboard`,
    );
  } catch (e) {
    report('Courier serviceability', false, `HTTP ${e?.response?.status || ''} ${e?.response?.data?.message || e?.message || ''}`.trim());
  }

  return finish(results.every((r) => r.ok) ? 0 : 1);
}

function finish(code) {
  console.log(`\n=== ${code === 0 ? 'ALL CHECKS PASSED' : 'CHECKS FAILED'} ===`);
  console.log('No shipments were created, no AWB assigned, no pickup scheduled, no wallet balance consumed.');
  process.exit(code);
}

// Courier eligibility for the requested payment mode — exported for tests.
function isCourierBlocked(c) {
  return c?.blocked === true || Number(c?.blocked) === 1 || String(c?.blocked).toLowerCase() === 'true';
}
function isCourierEligible(c, cod) {
  if (isCourierBlocked(c)) return false;
  if (cod === 1) return Number(c?.cod) === 1;
  return true;
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Verification script error:', e?.message || e);
    process.exit(1);
  });
}

module.exports = { isExactProdUrl, isCourierBlocked, isCourierEligible, PROD_HOST };
