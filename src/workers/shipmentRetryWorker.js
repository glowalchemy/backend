const mongoose = require('mongoose');
const { Shipment } = require('../models/shipment');
const { Order } = require('../models/order');
const { ensureShipmentForOrder } = require('../services/shipmentLifecycle');
const { isShiprocketEnabled } = require('../services/shiprocket.service');

async function retryFailedShipments() {
  try {
    // Respect the master enablement switch — no provider calls when disabled.
    if (!isShiprocketEnabled()) return;

    const now = new Date();
    const staleCreatingBefore = new Date(Date.now() - 10 * 60 * 1000);
    const failedShipments = await Shipment.find({
      $or: [
        { status: 'failed', nextRetryAfter: { $lte: now }, retryCount: { $lt: 5 } },
        // Recover 'creating' placeholders orphaned by a crash (>10 min old)
        { status: 'creating', updatedAt: { $lt: staleCreatingBefore } },
      ],
    });

    for (const shipment of failedShipments) {
      try {
        console.log(`Retrying shipment for order ${shipment.order}, attempt ${shipment.retryCount + 1}`);
        const order = await Order.findById(shipment.order);
        if (!order) continue;

        // Idempotent helper: reuses the failed shipment record and never
        // creates a duplicate Shiprocket order.
        const result = await ensureShipmentForOrder(order, {});

        if (result.ok && result.shipment) {
          // Success: shipment record already finalized by the helper.
          // Update order status to paid if it was processing with pending shipment
          if (order.status === 'processing') {
            await Order.updateOne(
              { _id: order._id },
              {
                $set: { status: 'paid' },
                $push: {
                  statusHistory: { status: 'paid', at: new Date().toISOString(), source: 'shiprocket_retry' },
                },
              }
            );
          }
        } else if (!result.ok) {
          // Still failed: the helper already incremented retryCount and set
          // nextRetryAfter with exponential backoff. Nothing more to do.
          console.warn(`Retry attempt failed for shipment ${shipment._id}: ${result.error?.message}`);
        }
      } catch (e) {
        console.error(`Retry failed for shipment ${shipment._id}:`, e);
        await Shipment.updateOne(
          { _id: shipment._id },
          {
            $set: {
              retryCount: shipment.retryCount + 1,
              lastError: e.message,
              lastRetryAt: new Date(),
            },
            $push: {
              eventHistory: { status: 'failed', at: new Date(), raw: { error: e.message } },
            },
          }
        );
      }
    }
  } catch (e) {
    console.error('Retry worker error:', e);
  }
}

module.exports = { retryFailedShipments };
