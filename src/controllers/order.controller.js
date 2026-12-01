const { Order } = require('../models/order');
const { ensureShipmentForOrder } = require('../services/shipmentLifecycle');
const { isAutoShipmentCreationEnabled } = require('../services/shiprocket.service');

async function createShiprocketShipmentAfterPaymentSuccess({ orderId }) {
  const order = await Order.findById(orderId);
  if (!order) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    throw err;
  }

  // Manual fulfillment mode: automatic shipment creation is disabled unless
  // SHIPROCKET_AUTO_CREATE_SHIPMENT=true. Admins create shipments explicitly.
  if (!isAutoShipmentCreationEnabled()) {
    return { ok: true, shipment: null, created: false, skipped: 'manual_mode' };
  }

  const result = await ensureShipmentForOrder(order, {});
  if (!result.ok) {
    const err = result.error || new Error('Shiprocket shipment creation failed');
    err.statusCode = err.statusCode || 502;
    throw err;
  }

  return { ok: true, shipment: result.shipment, created: result.created, skipped: result.skipped };
}

module.exports = {
  createShiprocketShipmentAfterPaymentSuccess,
};
