/**
 * shipmentLifecycle.js — Idempotent Shiprocket shipment creation.
 *
 * Guarantees at-most-once Shiprocket order creation per internal order:
 *  1. An existing non-failed Shipment record short-circuits (returns it).
 *  2. A 'creating' placeholder document is inserted atomically; a duplicate
 *     key error means another request already claimed the slot.
 *  3. Only the claim holder calls the Shiprocket API, then finalizes the
 *     record. Failures mark the shipment 'failed' for the retry worker.
 *  4. Before any (re)creation attempt on an ambiguous record, the provider
 *     is queried by our stable order reference (orderNumber →
 *     channel_order_id) so a crash/timeout after provider-side success does
 *     not produce a duplicate Shiprocket order.
 */

const { Shipment } = require('../models/shipment');
const {
  createShipmentForOrder,
  findOrdersByChannelOrderId,
  extractAwbInfo,
  getShiprocketEnv,
  assertSandboxDbIsolation,
  isShiprocketEnabled,
} = require('./shiprocket.service');
const { normalizeShiprocketStatus } = require('./shiprocketStatus');

const STALE_CREATING_MS = 10 * 60 * 1000; // 'creating' older than this is orphaned

function toShiprocketPaymentMethod(order) {
  const raw = String(order?.paymentMethod || '').toLowerCase();
  if (raw === 'cod' || raw === 'cash_on_delivery') return 'COD';
  return 'Prepaid';
}

function shipmentResultToFields(result) {
  return {
    shiprocketOrderId: String(result?.order_id || result?.id || ''),
    shiprocketShipmentId: String(result?.shipment_id || result?.shipments?.[0]?.shipment_id || ''),
    courierId: Number(result?.courier_id || result?.shipments?.[0]?.courier_id || 0) || 0,
    awbNumber: String(result?.awb_code || result?.shipments?.[0]?.awb_code || ''),
    courierName: String(result?.courier_name || result?.shipments?.[0]?.courier_name || ''),
    status: 'new',
    trackingUrl: String(result?.tracking_url || result?.shipments?.[0]?.tracking_url || ''),
    estimatedDelivery: result?.estimated_delivery_days
      ? new Date(Date.now() + Number(result.estimated_delivery_days) * 24 * 60 * 60 * 1000)
      : null,
    retryCount: 0,
    lastError: '',
    lastRetryAt: null,
    nextRetryAfter: null,
    updatedAt: new Date(),
  };
}

function isDuplicateKeyError(e) {
  return e?.code === 11000 || e?.code === 11001;
}

/**
 * Provider-side reconciliation: look up a previously created Shiprocket
 * order by our stable channel order id (orderNumber). Returns normalized
 * shipment fields when found, null when the provider has no such order.
 * Throws when the lookup itself fails — callers must NOT create a new
 * provider order in that case (the original may exist).
 */
async function reconcileWithProvider(order) {
  const matches = await findOrdersByChannelOrderId(order?.orderNumber);
  if (!matches.length) return null;
  // Prefer the most recent non-cancelled match.
  const srOrder = matches.find((o) => String(o?.status || '').toUpperCase() !== 'CANCELLED') || matches[0];

  const info = extractAwbInfo({ shipments: srOrder?.shipments || [], ...srOrder });
  const firstShipment = Array.isArray(srOrder?.shipments) ? srOrder.shipments[0] : null;

  const rawStatus = String(srOrder?.status || srOrder?.shipment_status || '');
  const normalized = normalizeShiprocketStatus(rawStatus) || 'new';

  return {
    shiprocketOrderId: String(srOrder?.id || srOrder?.order_id || ''),
    shiprocketShipmentId: String(info.shipmentId || firstShipment?.shipment_id || ''),
    courierId: Number(firstShipment?.courier_id || srOrder?.courier_id || 0) || 0,
    awbNumber: String(info.awbNumber || firstShipment?.awb_code || ''),
    courierName: String(info.courierName || firstShipment?.courier_name || ''),
    status: normalized === 'creating' ? 'new' : normalized,
    trackingUrl: String(info.trackingUrl || firstShipment?.tracking_url || ''),
    raw: srOrder,
  };
}

/**
 * Ensure a Shiprocket shipment exists for `order`.
 *
 * @param {object} order Mongoose Order document
 * @param {object} opts { paymentMethod, courierId, autoAssignAwb, schedulePickup, reconcile?:boolean }
 * @returns {Promise<{ok:boolean, created:boolean, shipment:object|null, result:object|null, error:Error|null, skipped?:string}>}
 */
async function ensureShipmentForOrder(order, { paymentMethod, reconcile = true, ...shiprocketOptions } = {}) {
  // Sandbox mode must be running against the dedicated sandbox database —
  // fail closed before touching any shipment record.
  assertSandboxDbIsolation();

  // Master switch: SHIPROCKET_ENABLED=false (or missing credentials) means
  // zero outbound Shiprocket calls — shipment creation is a no-op so order
  // flows (auto-create paths, admin retry) never touch the provider.
  if (!isShiprocketEnabled()) {
    return { ok: true, created: false, shipment: null, result: null, skipped: 'disabled' };
  }

  if (!order?._id) {
    return { ok: false, created: false, shipment: null, result: null, error: new Error('Order required') };
  }

  if (order.requiresManualInventoryReview) {
    return {
      ok: false,
      created: false,
      shipment: null,
      result: null,
      error: new Error('Order requires manual inventory review before shipment creation'),
    };
  }

  const pm = paymentMethod || toShiprocketPaymentMethod(order);

  const existing = await Shipment.findOne({ order: order._id });
  if (existing && existing.status !== 'failed' && existing.status !== 'creating') {
    return { ok: true, created: false, shipment: existing, result: null, skipped: 'already_exists' };
  }

  const staleBefore = new Date(Date.now() - STALE_CREATING_MS);

  let shipment;
  if (existing) {
    // Failed (or stale 'creating') record — atomically reclaim it. A fresh
    // 'creating' claim held by another in-flight request is never stolen.
    const claimed = await Shipment.findOneAndUpdate(
      {
        _id: existing._id,
        $or: [
          { status: 'failed' },
          { status: 'creating', updatedAt: { $lt: staleBefore } },
        ],
      },
      { $set: { status: 'creating', lastRetryAt: new Date(), updatedAt: new Date() } },
      { new: true },
    );
    if (!claimed) {
      return { ok: true, created: false, shipment: existing, result: null, skipped: 'in_progress' };
    }
    shipment = claimed;
  } else {
    try {
      shipment = await Shipment.create({
        order: order._id,
        environment: getShiprocketEnv(),
        status: 'creating',
        eventHistory: [{ status: 'creating', at: new Date(), raw: { source: 'shipment_lifecycle' } }],
      });
    } catch (e) {
      if (isDuplicateKeyError(e)) {
        const dup = await Shipment.findOne({ order: order._id });
        return { ok: true, created: false, shipment: dup, result: null, skipped: 'already_exists' };
      }
      throw e;
    }
  }

  try {
    // Ambiguous-state reconciliation: if a previous attempt may have reached
    // Shiprocket but the response was lost (crash/timeout), adopt the
    // provider-side order instead of creating a duplicate.
    if (reconcile && !shipment.shiprocketOrderId) {
      const found = await reconcileWithProvider(order);
      if (found) {
        const updated = await Shipment.findOneAndUpdate(
          { _id: shipment._id },
          {
            $set: {
              shiprocketOrderId: found.shiprocketOrderId,
              shiprocketShipmentId: found.shiprocketShipmentId,
              courierId: found.courierId,
              awbNumber: found.awbNumber,
              courierName: found.courierName,
              status: ['creating', 'failed'].includes(found.status) ? 'new' : found.status,
              trackingUrl: found.trackingUrl,
              retryCount: 0,
              lastError: '',
              lastRetryAt: null,
              nextRetryAfter: null,
              updatedAt: new Date(),
            },
            $push: {
              eventHistory: {
                status: 'reconciled',
                at: new Date(),
                raw: { source: 'provider_reconciliation', shiprocketOrderId: found.shiprocketOrderId },
              },
            },
          },
          { new: true },
        );
        return { ok: true, created: true, shipment: updated, result: found.raw || found, error: null, reconciled: true };
      }
    }

    const result = await createShipmentForOrder(order, { paymentMethod: pm, ...shiprocketOptions });

    const updated = await Shipment.findOneAndUpdate(
      { _id: shipment._id },
      {
        $set: shipmentResultToFields(result),
        $push: { eventHistory: { status: 'new', at: new Date(), raw: result } },
      },
      { new: true },
    );

    return { ok: true, created: true, shipment: updated, result, error: null };
  } catch (e) {
    const retryCount = Number(shipment.retryCount || 0) + 1;
    const nextRetryAfter = new Date(Date.now() + Math.min(300, 30 * Math.pow(2, retryCount - 1)) * 1000);
    const failed = await Shipment.findOneAndUpdate(
      { _id: shipment._id },
      {
        $set: {
          status: 'failed',
          lastError: String(e?.message || 'Shiprocket error').slice(0, 1000),
          lastRetryAt: new Date(),
          nextRetryAfter,
          retryCount,
          updatedAt: new Date(),
        },
        $push: { eventHistory: { status: 'failed', at: new Date(), raw: { error: e?.message, details: e?.raw || e?.code } } },
      },
      { new: true },
    ).catch(() => null);

    return { ok: false, created: false, shipment: failed || shipment, result: null, error: e };
  }
}

module.exports = {
  ensureShipmentForOrder,
  toShiprocketPaymentMethod,
};
