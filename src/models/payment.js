// cspell:ignore phonepe paytm
const mongoose = require('mongoose');

// Minimal Payment schema for JS runtime (mirrors src/models/payment.ts + fields used in routes/payments.js)
const PaymentSchema = new mongoose.Schema(
  {
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: false },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    provider: { type: String, enum: ['razorpay', 'phonepe', 'paytm', 'upi', 'direct_upi'], default: 'upi', required: true },

    merchantOrderId: { type: String, sparse: true },
    providerOrderId: { type: String, unique: true, sparse: true },
    providerPaymentId: { type: String },
    providerTransactionId: { type: String },
    providerSignature: { type: String },
    paymentReference: { type: String },
    verifiedUTR: { type: String, sparse: true },

    razorpayOrderId: { type: String, unique: true, sparse: true },
    razorpayPaymentId: { type: String },
    razorpaySignature: { type: String },

    transactionId: { type: String },
    paymentMode: { type: String },
    providerStatus: { type: String },

    amount: { type: Number, required: true },
    amountPaise: { type: Number },
    currency: { type: String, required: true, default: 'INR' },
    status: {
      type: String,
      enum: ['pending', 'processing', 'under_review', 'completed', 'failed', 'expired', 'cancelled', 'partially_refunded', 'refunded'],
      default: 'pending',
    },
    paymentMethod: { type: String, enum: ['razorpay', 'phonepe', 'paytm', 'upi', 'direct_upi'], default: 'upi' },

    verificationStatus: {
      type: String,
      enum: ['unverified', 'manual_review_required', 'verified', 'rejected', 'expired'],
      default: 'unverified',
    },
    verificationSource: {
      type: String,
      enum: ['none', 'authorized_provider_api', 'authorized_webhook', 'admin_manual_bank_reconciliation'],
      default: 'none',
    },
    verifiedAt: { type: Date },
    expiresAt: { type: Date },
    idempotencyKey: { type: String, sparse: true },
    reconciliationStatus: {
      type: String,
      enum: ['none', 'pending', 'reconciled', 'mismatch', 'late_payment'],
      default: 'none',
    },
    refundStatus: {
      type: String,
      enum: ['none', 'pending', 'partially_refunded', 'refunded', 'manual_required'],
      default: 'none',
    },

    metadata: { type: mongoose.Schema.Types.Mixed, required: false },

    paidAtIso: { type: String },
    failedAtIso: { type: String },
    refundedAtIso: { type: String },
    orderClaimAt: { type: String },

    eventHistory: [
      {
        provider: { type: String },
        event: { type: String },
        state: { type: String },
        at: { type: String },
        orderId: { type: String },
        merchantOrderId: { type: String },
        transactionId: { type: String },
        paymentMode: { type: String },
        amount: { type: mongoose.Schema.Types.Mixed },
        timestamp: { type: mongoose.Schema.Types.Mixed },
        amountMismatch: { type: Boolean },
        currencyMismatch: { type: Boolean },
        verificationFailed: { type: Boolean },
        transitionRejected: { type: Boolean },
        refundId: { type: String },
        refundAmount: { type: mongoose.Schema.Types.Mixed },
        raw: { type: mongoose.Schema.Types.Mixed },
      },
    ],
  },
  { timestamps: true },
);

const Payment = mongoose.models.Payment || mongoose.model('Payment', PaymentSchema);

module.exports = { Payment, PaymentModel: Payment };
