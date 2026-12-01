/**
 * Canonical Shiprocket status normalization.
 *
 * Single source of truth used by the webhook, the polling sync cron, the
 * admin sync routes and the tracking API facade. Maps Shiprocket tracking
 * labels (current_status / shipment_status / sr-status-label / scans) to the
 * internal normalized statuses shared by Order and Shipment.
 *
 * Returns null for unrecognized statuses so callers can skip the update
 * instead of regressing an order to a wrong state.
 */

const STATUS_RANK = {
  new: 1,
  processing: 2,
  shipped: 3,
  // Return-leg intermediate stages sit between dispatch and terminal return.
  return_initiated: 3.5,
  return_in_transit: 3.75,
  delivered: 4,
  // Terminal / exception states share the top rank; they are handled
  // explicitly by callers (never "upgraded" back to a forward state).
  cancelled: 5,
  returned: 5,
  failed: 2,
  creating: 0,
};

// Shipment statuses that represent the return leg (R2O / reverse pickup).
const RETURN_LEG_STATUSES = ['return_initiated', 'return_in_transit', 'returned'];

const LABEL_MAP = {
  // Forward journey
  'new': 'new',
  'order placed': 'new',
  'order confirmed': 'processing',
  'confirmed': 'processing',
  'packed': 'processing',
  'processing': 'processing',
  'ready to ship': 'processing',
  'pickup scheduled': 'processing',
  'pickups & manifests': 'processing',
  'pickups and manifests': 'processing',
  'manifest generated': 'processing',
  'manifested': 'processing',
  'picked up': 'shipped',
  'pickup failed': 'failed',
  'in transit': 'shipped',
  'in-transit': 'shipped',
  'out for delivery': 'shipped',
  'out for del': 'shipped',
  'ofd': 'shipped',
  'dispatched': 'shipped',
  'shipped': 'shipped',
  'on the way': 'shipped',
  'reached destination hub': 'shipped',
  'delivered': 'delivered',
  'delivery completed': 'delivered',

  // Exceptions / terminal
  'cancelled': 'cancelled',
  'canceled': 'cancelled',
  'cancel': 'cancelled',
  'rejected': 'cancelled',
  // Return leg — granular stages; only terminal labels map to 'returned'.
  'rto initiated': 'return_initiated',
  'rto': 'return_initiated',
  'return initiated': 'return_initiated',
  'return requested': 'return_initiated',
  'return in transit': 'return_in_transit',
  'rto in transit': 'return_in_transit',
  'rto delivered': 'returned',
  'rto acknowledged': 'returned',
  'return delivered': 'returned',
  'return received': 'returned',
  'returned': 'returned',
  'undelivered': 'returned',
  'failed': 'failed',
  'delivery failed': 'failed',
  'lost': 'failed',
  'damaged': 'failed',
};

// Common Shiprocket short codes seen in tracking feeds.
const CODE_MAP = {
  NEW: 'new',
  PICKED_UP: 'shipped',
  IN_TRANSIT: 'shipped',
  OUT_FOR_DELIVERY: 'shipped',
  DELIVERED: 'delivered',
  DEL: 'delivered',
  DLV: 'delivered',
  D: 'delivered',
  DISPATCHED: 'shipped',
  SHIPPED: 'shipped',
  ON_THE_WAY: 'shipped',
  OUT_FOR_DEL: 'shipped',
  OFD: 'shipped',
  PROCESSING: 'processing',
  PACKED: 'processing',
  READY_TO_SHIP: 'processing',
  ORDER_PLACED: 'new',
  ORDER_CONFIRMED: 'processing',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  CANCEL: 'cancelled',
  REJECTED: 'cancelled',
  RETURNED: 'returned',
  RETURN: 'return_initiated',
  RETURN_DELIVERED: 'returned',
  RETURN_RECEIVED: 'returned',
  RETURN_REQUESTED: 'return_initiated',
  RETURN_INITIATED: 'return_initiated',
  RTO_INITIATED: 'return_initiated',
  RTO: 'return_initiated',
  RTO_IN_TRANSIT: 'return_in_transit',
  RETURN_IN_TRANSIT: 'return_in_transit',
  RTO_DELIVERED: 'returned',
  RTO_ACKNOWLEDGED: 'returned',
  UNDELIVERED: 'returned',
  FAILED: 'failed',
  LOST: 'failed',
  DAMAGED: 'failed',
};

function normalizeShiprocketStatus(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;

  const lower = s.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (LABEL_MAP[lower]) return LABEL_MAP[lower];

  const upper = s.toUpperCase().replace(/[\s-]+/g, '_');
  if (CODE_MAP[upper]) return CODE_MAP[upper];

  return null;
}

/**
 * Returns true when `next` represents forward progress over `current`.
 * Terminal states (delivered/cancelled/returned) never regress.
 */
function isForwardOrEqual(current, next) {
  // 'cancelled' and 'returned' are fully terminal.
  if (['cancelled', 'returned'].includes(current)) return current === next;
  // 'delivered' only advances into the return leg (RTO / reverse shipment).
  if (current === 'delivered') {
    return next === 'delivered' || RETURN_LEG_STATUSES.includes(next);
  }
  if (['cancelled', 'returned'].includes(next)) return true; // exceptions may arrive any time
  // Return-leg stages are forward progress once dispatched.
  if (RETURN_LEG_STATUSES.includes(next)) {
    return ['shipped', 'delivered', 'return_initiated', 'return_in_transit'].includes(current);
  }
  return (STATUS_RANK[next] ?? 0) >= (STATUS_RANK[current] ?? 0);
}

/**
 * Maps a normalized shipment status to the internal Order status, or null
 * when the shipment event must not change the order status (e.g. return-leg
 * intermediate stages, or 'failed' which never downgrades silently).
 */
const SHIPMENT_TO_ORDER_STATUS = {
  new: 'processing',
  processing: 'processing',
  shipped: 'shipped',
  delivered: 'delivered',
  cancelled: 'cancelled',
  returned: 'returned',
  return_initiated: null,
  return_in_transit: null,
  failed: null,
};

module.exports = {
  STATUS_RANK,
  RETURN_LEG_STATUSES,
  SHIPMENT_TO_ORDER_STATUS,
  normalizeShiprocketStatus,
  isForwardOrEqual,
};
