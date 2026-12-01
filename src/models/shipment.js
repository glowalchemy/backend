const mongoose = require('mongoose');

const shipmentSchema = new mongoose.Schema({
  order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, unique: true },
  // Which Shiprocket environment created this shipment — sandbox shipments
  // must never be mistaken for production fulfillment records.
  environment: { type: String, enum: ['production', 'sandbox'], default: 'production' },
  shiprocketOrderId: { type: String, required: false, default: '' },
  shiprocketShipmentId: { type: String, required: false, default: '' },
  courierId: { type: Number, required: false, default: 0 },
  awbNumber: { type: String, required: false, default: '' },
  courierName: { type: String, required: false, default: '' },
  status: { type: String, required: true, enum: ['creating', 'new', 'processing', 'shipped', 'delivered', 'cancelled', 'returned', 'failed', 'return_initiated', 'return_in_transit'], default: 'new' },
  // Raw Shiprocket status for admin display
  shiprocketRawStatus: { type: String, default: '' },
  trackingUrl: { type: String },
  estimatedDelivery: { type: Date },
  shippedAt: { type: Date },
  deliveredAt: { type: Date },
  cancelledAt: { type: Date },
  returnedAt: { type: Date },
  returnAwbNumber: { type: String, default: '' },
  lastSyncAt: { type: Date, default: null },
  forceSynced: { type: Boolean, default: false },
  // Idempotent webhook event dedupe keys (sha1 of awb|order|timestamp|status)
  webhookEvents: [{
    eventKey: { type: String, required: true },
    at: { type: Date, required: true },
  }],
  // Retry and fail-safe fields
  retryCount: { type: Number, default: 0 },
  lastError: { type: String },
  lastRetryAt: { type: Date },
  nextRetryAfter: { type: Date },
  eventHistory: [{
    status: { type: String, required: true },
    at: { type: Date, required: true },
    raw: { type: mongoose.Schema.Types.Mixed },
  }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

shipmentSchema.pre('save', function (next) {
  this.updatedAt = new Date();
  next();
});

const Shipment = mongoose.models.Shipment || mongoose.model('Shipment', shipmentSchema);

module.exports = { Shipment, ShipmentModel: Shipment };
