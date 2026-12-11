// Payment status transitions (allowed)
const PAYMENT_TRANSITIONS = {
  pending: ['processing', 'under_review', 'completed', 'failed', 'expired', 'cancelled'],
  processing: ['under_review', 'completed', 'failed', 'expired', 'cancelled'],
  under_review: ['completed', 'failed', 'expired', 'cancelled'],
  completed: ['partially_refunded', 'refunded'],
  partially_refunded: ['partially_refunded', 'refunded'],
  failed: ['pending'],
  expired: ['completed'], // late payment reconciliation only
  cancelled: ['completed'], // late payment reconciliation only
  refunded: [], // terminal
};

// Order status transitions (allowed)
const ORDER_TRANSITIONS = {
  new: ['processing', 'paid', 'shipped', 'cancelled'],
  processing: ['paid', 'shipped', 'cancelled'],
  paid: ['shipped', 'cancelled'],
  paid_but_shipment_failed: ['paid', 'shipped', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  delivered: [], // terminal
  cancelled: [], // terminal
  returned: [], // terminal
};

// Shipment status transitions (allowed)
const SHIPMENT_TRANSITIONS = {
  creating: ['new', 'failed', 'cancelled'],
  new: ['processing', 'shipped', 'delivered', 'cancelled', 'failed'],
  processing: ['shipped', 'delivered', 'cancelled', 'failed'],
  shipped: ['delivered', 'cancelled', 'returned', 'return_initiated'],
  delivered: ['return_initiated'], // post-delivery returns only
  return_initiated: ['return_in_transit', 'returned', 'cancelled'],
  return_in_transit: ['returned', 'cancelled'],
  cancelled: [], // terminal
  returned: [], // terminal
  failed: ['new', 'cancelled'],
};

function isValidTransition(type, from, to) {
  const map = {
    payment: PAYMENT_TRANSITIONS,
    order: ORDER_TRANSITIONS,
    shipment: SHIPMENT_TRANSITIONS,
  }[type];
  if (!map || !map[from]) return false;
  return map[from].includes(to);
}

function validateTransition(type, from, to) {
  const valid = isValidTransition(type, from, to);
  if (!valid) {
    throw new Error(`Invalid ${type} status transition: ${from} -> ${to}`);
  }
  return true;
}

module.exports = {
  PAYMENT_TRANSITIONS,
  ORDER_TRANSITIONS,
  SHIPMENT_TRANSITIONS,
  isValidTransition,
  validateTransition,
};
