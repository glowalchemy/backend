/**
 * Payment reconciliation worker.
 *
 * Periodically polls PhonePe for payments still in `pending` state older than
 * a threshold (e.g. user closed the tab before the webhook/verify ran) and
 * syncs the provider-side state into the Payment document.
 *
 * Order creation is intentionally NOT performed here — it stays in the
 * webhook and /verify paths which own the full order-creation logic. This
 * worker guarantees payment status correctness; the next user visit to
 * /summary (verify) or a webhook retry completes order creation.
 */

const mongoose = require('mongoose');
const { Payment } = require('../models/payment');
const phonepeService = require('../services/phonepe.service');

const PENDING_AGE_MS = 15 * 60 * 1000; // only reconcile payments pending > 15 min
const BATCH_LIMIT = 50;
const MAX_ATTEMPTS = 20; // stored in metadata.reconcileAttempts

function normalizeState(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'COMPLETED' || s === 'SUCCESS') return 'completed';
  if (s === 'FAILED') return 'failed';
  if (s === 'REFUNDED' || s === 'REFUND') return 'refunded';
  return 'pending';
}

// Statuses that must never be regressed by a stale provider response.
const TERMINAL_STATUSES = new Set(['completed', 'refunded']);

async function reconcilePendingPayments() {
  if (!phonepeService.isPhonePeEnabled() || !phonepeService.isPhonePeConfigured()) return { checked: 0 };
  try {
    phonepeService.assertPhonePeSandboxDbIsolation();
  } catch (_e) {
    return { checked: 0 };
  }

  const db = mongoose.connection.db;
  if (!db) return { checked: 0 };

  const cutoff = new Date(Date.now() - PENDING_AGE_MS);
  const candidates = await Payment.find({
    provider: 'phonepe',
    status: 'pending',
    createdAt: { $lt: cutoff },
    'metadata.reconcileAttempts': { $not: { $gte: MAX_ATTEMPTS } },
  })
    .select('_id providerOrderId amount currency status metadata')
    .limit(BATCH_LIMIT)
    .lean();

  if (!candidates.length) return { checked: 0 };

  const client = phonepeService.getPhonePeClient();
  let updated = 0;

  for (const payment of candidates) {
    const providerOrderId = String(payment.providerOrderId || '').trim();
    if (!providerOrderId) continue;

    try {
      // eslint-disable-next-line no-await-in-loop
      const resp = await client.getOrderStatus(providerOrderId, true);
      const providerState = String(resp?.state || resp?.status || resp?.data?.state || '').toUpperCase();
      const nextStatus = normalizeState(providerState);

      if (nextStatus === 'pending') {
        // Still pending at provider — just bump the attempt counter.
        // eslint-disable-next-line no-await-in-loop
        await Payment.updateOne(
          { _id: payment._id },
          { $inc: { 'metadata.reconcileAttempts': 1 }, $set: { updatedAt: new Date() } },
        );
        continue;
      }

      const nowIso = new Date().toISOString();

      // Amount/currency cross-check: when the provider reports them, they
      // must match the amount recorded at initiation before marking paid.
      let verificationFailed = false;
      if (nextStatus === 'completed') {
        const providerAmountPaise = Math.round(
          Number(resp?.amount ?? resp?.data?.amount ?? 0),
        );
        const providerCurrency = String(
          resp?.currency || resp?.data?.currency || '',
        ).trim().toUpperCase();
        const expectedPaise = Math.round(Number(payment.amount ?? 0) * 100);
        const paymentCurrency = String(payment.currency || 'INR').trim().toUpperCase();
        verificationFailed =
          (providerAmountPaise > 0 && providerAmountPaise !== expectedPaise) ||
          (!!providerCurrency && providerCurrency !== paymentCurrency);
        if (verificationFailed) {
          console.error('[paymentReconcile] Amount/currency mismatch — not completing:', {
            providerOrderId,
            expectedPaise,
            providerAmountPaise,
            paymentCurrency,
            providerCurrency,
          });
        }
      }

      const set = {
        providerStatus: providerState,
        updatedAt: new Date(),
      };
      // Never regress a terminal status (completed/refunded) — defensive,
      // since we only query 'pending' payments this should not trigger.
      if (!TERMINAL_STATUSES.has(String(payment.status)) && !verificationFailed) {
        set.status = nextStatus;
      }
      if (nextStatus === 'completed' && !verificationFailed) set.paidAtIso = nowIso;
      if (nextStatus === 'failed') set.failedAtIso = nowIso;
      if (nextStatus === 'refunded') set.refundedAtIso = nowIso;

      // eslint-disable-next-line no-await-in-loop
      await Payment.updateOne(
        { _id: payment._id },
        {
          $set: set,
          $inc: { 'metadata.reconcileAttempts': 1 },
          $push: {
            eventHistory: {
              $each: [
                {
                  provider: 'phonepe',
                  event: 'reconcile',
                  state: providerState,
                  at: nowIso,
                  merchantOrderId: providerOrderId,
                  amount: Number(payment.amount ?? 0),
                  raw: resp,
                },
              ],
              $slice: -200,
            },
          },
        },
      );
      updated += 1;
    } catch (e) {
      console.error(`[paymentReconcile] Failed for ${providerOrderId}:`, e?.message || e);
      // eslint-disable-next-line no-await-in-loop
      await Payment.updateOne(
        { _id: payment._id },
        { $inc: { 'metadata.reconcileAttempts': 1 }, $set: { updatedAt: new Date() } },
      ).catch(() => {});
    }
  }

  return { checked: candidates.length, updated };
}

module.exports = { reconcilePendingPayments, PENDING_AGE_MS, BATCH_LIMIT, MAX_ATTEMPTS };
