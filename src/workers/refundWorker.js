const mongoose = require('mongoose');

const { Payment } = require('../models/payment');
const { Order } = require('../models/order');
const { UserModel } = require('../models/user');
const { initiatePhonePeRefund } = require('../services/phonepeRefund');
const phonepeService = require('../services/phonepe.service');
const { validateTransition } = require('../middleware/stateMachine');
const domainEvents = require('../services/domainEvents');

async function processDueRefunds() {
  try {
    // Fail closed before touching the database: when PhonePe is disabled or
    // unconfigured, approved refund requests must stay queued untouched —
    // no reads-aside mutations, no claims, no provider calls.
    if (!phonepeService.isPhonePeEnabled() || !phonepeService.isPhonePeConfigured()) {
      return;
    }

    const db = mongoose.connection.db;
    if (!db) return;

    const now = new Date();

    const due = await db
      .collection('refund_requests')
      .find({
        status: 'approved',
        refundDueAt: { $lte: now.toISOString() },
        $or: [{ attemptCount: { $exists: false } }, { attemptCount: { $lt: 5 } }],
      })
      .limit(25)
      .toArray();

    for (const reqDoc of due) {
      const requestId = String(reqDoc?._id || '');
      const paymentId = String(reqDoc?.paymentId || '').trim();
      const orderId = String(reqDoc?.orderId || '').trim();

      try {
        if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
          throw new Error('Invalid paymentId on refund request');
        }

        const payment = await Payment.findById(paymentId);
        if (!payment) {
          throw new Error('Payment not found');
        }

        try {
          validateTransition('payment', payment.status, 'refunded');
        } catch (e) {
          throw new Error(e.message || 'Invalid payment transition');
        }

        // Refund only the remaining (non-refunded) balance.
        const alreadyRefunded = Number(payment.metadata?.refundedAmount ?? 0) || 0;
        const remaining = Math.round((Number(payment.amount ?? 0) - alreadyRefunded) * 100) / 100;
        if (remaining <= 0) {
          throw new Error('Payment already fully refunded');
        }

        // Atomic claim to prevent concurrent duplicate refunds.
        const claimStaleMs = 10 * 60 * 1000;
        const staleBefore = new Date(Date.now() - claimStaleMs).toISOString();
        const claimed = await Payment.findOneAndUpdate(
          {
            _id: payment._id,
            status: 'completed',
            $or: [
              { refundClaimAt: { $exists: false } },
              { refundClaimAt: null },
              { refundClaimAt: { $lt: staleBefore } },
            ],
          },
          { $set: { refundClaimAt: new Date().toISOString() } },
          { new: true },
        );
        if (!claimed) {
          throw new Error('A refund is already in progress for this payment');
        }

        let refundResult;
        try {
          refundResult = await initiatePhonePeRefund({
            payment,
            amount: remaining,
            reason: 'Auto refund after admin approval',
          });
        } catch (e) {
          await Payment.updateOne({ _id: payment._id }, { $unset: { refundClaimAt: '' } });
          throw e;
        }

        const nowIso = new Date().toISOString();
        const newRefundedTotal = Math.round((alreadyRefunded + remaining) * 100) / 100;

        await Payment.updateOne(
          { _id: payment._id },
          {
            $set: {
              status: 'refunded',
              refundedAtIso: nowIso,
              updatedAt: new Date(),
              'metadata.refundedAmount': newRefundedTotal,
            },
            $unset: { refundClaimAt: '' },
            $push: {
              eventHistory: {
                provider: 'phonepe',
                event: 'refund_initiated',
                state: 'PENDING',
                at: nowIso,
                raw: refundResult,
              },
            },
          },
        );

        await db.collection('refund_requests').updateOne(
          { _id: reqDoc._id },
          {
            $set: {
              status: 'completed',
              processedAt: nowIso,
              updatedAt: nowIso,
              lastError: '',
              raw: refundResult,
            },
            $inc: { attemptCount: 1 },
          },
        );

        try {
          const order = orderId && mongoose.Types.ObjectId.isValid(orderId) ? await Order.findById(orderId) : null;
          const user = payment.user ? await UserModel.findById(payment.user) : null;
          if (user && order) {
            domainEvents.emit('payment:refunded', { user, order, payment });
          }
        } catch (e) {
          console.error('Refund domain event error:', e);
        }
      } catch (e) {
        const errMsg = e && e.message ? String(e.message) : 'Refund processing failed';
        console.error(`Refund worker failed (request ${requestId}):`, e);

        await db.collection('refund_requests').updateOne(
          { _id: reqDoc._id },
          {
            $set: {
              status: 'approved',
              updatedAt: new Date().toISOString(),
              lastError: errMsg,
            },
            $inc: { attemptCount: 1 },
          },
        );
      }
    }
  } catch (e) {
    console.error('Refund worker error:', e);
  }
}

module.exports = { processDueRefunds };
