const crypto = require('crypto');

// PhonePe checksum verification (X-VERIFY header)
function verifyPhonePeChecksum({ base64Payload, apiPath, xVerify }) {
  const saltKey = process.env.PHONEPE_SALT_KEY;
  const saltIndex = process.env.PHONEPE_SALT_INDEX;
  if (!saltKey || !saltIndex) {
    return { ok: false, reason: 'Missing PHONEPE_SALT_KEY or PHONEPE_SALT_INDEX' };
  }

  const expectedChecksum = crypto.createHash('sha256').update(`${base64Payload}${apiPath}${saltKey}`).digest('hex');
  const expectedHeader = `${expectedChecksum}###${saltIndex}`;

  const isValid = xVerify === expectedHeader;
  if (!isValid) {
    console.error('PhonePe checksum mismatch:', { expected: expectedHeader, got: xVerify });
  }
  return { ok: isValid, reason: isValid ? null : 'Checksum mismatch' };
}

// PhonePe basic auth validation (username:password SHA256)
function verifyPhonePeBasicAuth(req) {
  const username = process.env.PHONEPE_WEBHOOK_USERNAME;
  const password = process.env.PHONEPE_WEBHOOK_PASSWORD;
  if (!username || !password) {
    return { ok: false, reason: 'Missing PHONEPE_WEBHOOK_USERNAME or PHONEPE_WEBHOOK_PASSWORD' };
  }

  const expectedHash = crypto.createHash('sha256').update(`${username}:${password}`).digest('hex');
  const authHeader = req.headers.authorization || '';
  const [scheme, hash] = authHeader.split(' ');
  if (scheme !== 'SHA256' || hash !== expectedHash) {
    console.error('PhonePe auth failed:', { scheme, hash, expected: expectedHash });
    return { ok: false, reason: 'Invalid Authorization header' };
  }
  return { ok: true };
}

// Shiprocket webhook authentication — the official mechanism is the shared
// token configured in the Shiprocket dashboard and sent as the `x-api-key`
// header. There is NO HMAC signature in the official spec, so
// SHIPROCKET_WEBHOOK_TOKEN is the single source of truth. Comparison is
// timing-safe; missing/invalid/outdated tokens are rejected before any
// database access.
function verifyShiprocketSignature({ apiKey }) {
  const expectedToken = String(process.env.SHIPROCKET_WEBHOOK_TOKEN || '').trim();
  if (!expectedToken) {
    return { ok: false, reason: 'SHIPROCKET_WEBHOOK_TOKEN is not configured' };
  }
  if (!apiKey) return { ok: false, reason: 'Missing x-api-key header' };
  const expectedBuf = Buffer.from(expectedToken);
  const gotBuf = Buffer.from(String(apiKey));
  if (expectedBuf.length !== gotBuf.length) {
    return { ok: false, reason: 'Invalid x-api-key token' };
  }
  const ok = crypto.timingSafeEqual(expectedBuf, gotBuf);
  return { ok, reason: ok ? null : 'Invalid x-api-key token' };
}

// Idempotency: reject duplicate events using event_id.
// Atomic claim via findOneAndUpdate — concurrent duplicate deliveries cannot
// both pass (the filter is re-evaluated under the document lock).
async function ensureIdempotency({ db, collection, eventId, orderId }) {
  if (!eventId) return { ok: true };
  const claim = await db.collection(collection).findOneAndUpdate(
    { _id: orderId, 'webhookEvents.eventId': { $ne: eventId } },
    {
      $push: {
        webhookEvents: {
          $each: [{ eventId, receivedAt: new Date() }],
          $slice: -200,
        },
      },
    },
  );
  if (claim && claim.value) return { ok: true };
  // Claim failed: either the event was already recorded (duplicate) or the
  // document does not exist.
  const exists = await db.collection(collection).findOne({ _id: orderId }, { projection: { _id: 1 } });
  if (!exists) return { ok: true };
  return { ok: false, reason: 'Duplicate event', duplicate: true };
}

// Log failed verification attempts — never log payload contents
// (webhook bodies contain customer PII) or credential material.
function logWebhookFailure(provider, reason, ip, body) {
  console.error(`[WEBHOOK-${provider}] Verification failed:`, {
    reason,
    ip,
    timestamp: new Date().toISOString(),
    payloadKeys: body && typeof body === 'object' ? Object.keys(body).slice(0, 20) : [],
    payloadBytes: body ? String(JSON.stringify(body)).length : 0,
  });
}

module.exports = {
  verifyPhonePeChecksum,
  verifyPhonePeBasicAuth,
  verifyShiprocketSignature,
  ensureIdempotency,
  logWebhookFailure,
};
