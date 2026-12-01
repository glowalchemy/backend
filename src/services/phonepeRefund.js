/**
 * PhonePe refund initiation.
 *
 * Uses the PG v2 Standard Checkout SDK (clientId/clientSecret credentials)
 * via services/phonepe.service.js — the same auth scheme as payment
 * initiation/status. The legacy PG v1 Salt Key/X-VERIFY scheme has been
 * removed; PHONEPE_SALT_KEY / PHONEPE_SALT_INDEX / PHONEPE_BASE_URL /
 * PHONEPE_MERCHANT_ID are deprecated and no longer used.
 */

const { initiatePhonePeRefundSDK } = require('./phonepe.service');

async function initiatePhonePeRefund({ payment, amount, reason }) {
  const providerOrderId = String(payment?.providerOrderId || '').trim();
  if (!providerOrderId) {
    throw new Error('Payment has no providerOrderId');
  }

  const amountRupees = Number(amount);
  if (!Number.isFinite(amountRupees) || amountRupees <= 0) {
    throw new Error('Valid refund amount is required');
  }

  const refundId = `refund_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;

  const json = await initiatePhonePeRefundSDK({
    providerOrderId,
    refundId,
    amountRupees,
  });

  return { ...(json && typeof json === 'object' ? json : { raw: json }), refundId, reason: reason || '' };
}

module.exports = { initiatePhonePeRefund };
