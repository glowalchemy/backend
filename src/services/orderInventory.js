/**
 * Authoritative Order & Inventory Integrity Service
 *
 * Centralizes:
 *  - Public catalog product eligibility checks (status, visibility, QA/test exclusion)
 *  - Authoritative stock resolution (management.inventory.stockQuantity ?? stock)
 *  - Atomic multi-item stock reservation with automatic compensating rollback
 *  - Crash-safe, idempotent stock restoration on order cancellation
 */

const mongoose = require('mongoose');
const { ProductModel } = require('../models/product');
const { TEST_PRODUCT_RX } = require('./catalogService');

function isProductPublicAndActive(product) {
  if (!product || typeof product !== 'object') return false;
  const status = String(product.status || '').trim().toLowerCase();
  if (status !== 'active' && status !== 'published') return false;

  const topVis = product.visibility;
  if (topVis !== undefined && topVis !== null && String(topVis).trim().toLowerCase() !== 'public') {
    return false;
  }

  const mgmtVis = product?.management?.basic?.visibility;
  if (mgmtVis !== undefined && mgmtVis !== null && String(mgmtVis).trim().toLowerCase() !== 'public') {
    return false;
  }

  const name = String(product.name || '');
  const slug = String(product.slug || '');
  const sku = String(product.sku || '');
  const tags = Array.isArray(product.tags) ? product.tags.map((t) => String(t || '')) : [];
  if (
    TEST_PRODUCT_RX.test(name) ||
    TEST_PRODUCT_RX.test(slug) ||
    TEST_PRODUCT_RX.test(sku) ||
    tags.some((t) => TEST_PRODUCT_RX.test(t))
  ) {
    return false;
  }

  return true;
}

function getEffectiveStock(product) {
  if (!product || typeof product !== 'object') return 0;
  const mgmtQty = product?.management?.inventory?.stockQuantity ?? product?.management?.inventory?.stock_quantity;
  const raw = mgmtQty !== undefined && mgmtQty !== null ? Number(mgmtQty) : Number(product.stock ?? 0);
  return Number.isFinite(raw) ? Math.max(0, raw) : 0;
}

/**
 * Validate requested items against DB products (existence, active/public, non-QA,
 * positive integer quantity, COD eligibility if isCod, and available stock).
 */
async function validateOrderItems(rawItems, { isCod = false } = {}) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  if (items.length === 0) {
    return { ok: false, statusCode: 400, message: 'Order items are required' };
  }

  const aggregated = new Map();
  for (const it of items) {
    const pid = String(it?.productId || '').trim();
    if (!pid || !mongoose.Types.ObjectId.isValid(pid)) {
      return { ok: false, statusCode: 400, message: 'Invalid productId in items' };
    }
    const qty = Number(it?.quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      return { ok: false, statusCode: 400, message: 'Item quantity must be a positive integer' };
    }
    aggregated.set(pid, (aggregated.get(pid) || 0) + qty);
  }

  const objectIds = Array.from(aggregated.keys()).map((id) => new mongoose.Types.ObjectId(id));
  const products = await ProductModel.find({ _id: { $in: objectIds } })
    .select({
      name: 1,
      slug: 1,
      sku: 1,
      tags: 1,
      status: 1,
      visibility: 1,
      stock: 1,
      price: 1,
      shippingCharge: 1,
      freeShipping: 1,
      weight: 1,
      dimensions: 1,
      codAvailable: 1,
      codCharge: 1,
      management: 1,
    })
    .lean();

  const productById = new Map(products.map((p) => [String(p._id), p]));

  for (const [pid, totalQty] of aggregated.entries()) {
    const p = productById.get(pid);
    if (!p || !isProductPublicAndActive(p)) {
      return { ok: false, statusCode: 400, message: 'One or more products are unavailable or no longer active' };
    }
    if (isCod) {
      const codAvailable = typeof p.codAvailable === 'boolean'
        ? p.codAvailable
        : Boolean(p?.management?.shipping?.codAvailable);
      if (!codAvailable) {
        return { ok: false, statusCode: 400, message: 'Cash on Delivery is not available for one or more items' };
      }
    }
    const available = getEffectiveStock(p);
    if (available < totalQty) {
      return {
        ok: false,
        statusCode: 409,
        message: available <= 0
          ? `${p.name || 'Product'} is out of stock`
          : `Only ${available} unit(s) available for ${p.name || 'Product'}`,
      };
    }
  }

  return { ok: true, productById, aggregated };
}

/**
 * Atomically reserve/deduct stock for all items.
 * If any item fails (concurrent depletion, inactive, etc.), all prior deductions
 * in this call are immediately rolled back.
 */
async function reserveStockForItems(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  const aggregated = new Map();
  for (const it of items) {
    const pid = String(it?.productId || '').trim();
    const qty = Number(it?.quantity);
    if (!pid || !mongoose.Types.ObjectId.isValid(pid) || !Number.isInteger(qty) || qty <= 0) {
      return { ok: false, statusCode: 400, message: 'Invalid product or quantity for stock reservation', reserved: [] };
    }
    aggregated.set(pid, (aggregated.get(pid) || 0) + qty);
  }

  // Deterministic order reduces contention/deadlocks across concurrent orders.
  const sortedEntries = Array.from(aggregated.entries()).sort(([a], [b]) => a.localeCompare(b));
  const reserved = [];

  for (const [pid, qty] of sortedEntries) {
    const oid = new mongoose.Types.ObjectId(pid);
    // Read once to know whether management.inventory.stockQuantity is tracked.
    // The actual decrement uses an atomic filter so concurrent requests cannot oversell.
    // eslint-disable-next-line no-await-in-loop
    const doc = await ProductModel.findById(oid)
      .select({ name: 1, slug: 1, sku: 1, tags: 1, status: 1, visibility: 1, stock: 1, 'management.basic.visibility': 1, 'management.inventory': 1 })
      .lean();

    if (!doc || !isProductPublicAndActive(doc)) {
      // eslint-disable-next-line no-await-in-loop
      await rollbackReservedStock(reserved);
      return { ok: false, statusCode: 400, message: 'One or more products are unavailable or no longer active', reserved: [] };
    }

    const hasMgmtQty = doc?.management?.inventory && typeof doc.management.inventory.stockQuantity === 'number';
    const filter = {
      _id: oid,
      status: { $in: ['active', 'published'] },
      ...(hasMgmtQty
        ? { 'management.inventory.stockQuantity': { $gte: qty } }
        : { stock: { $gte: qty } }),
    };

    const inc = hasMgmtQty
      ? { stock: -qty, 'management.inventory.stockQuantity': -qty }
      : { stock: -qty };

    // eslint-disable-next-line no-await-in-loop
    const updated = await ProductModel.findOneAndUpdate(filter, { $inc: inc }, { new: true });
    if (!updated) {
      // eslint-disable-next-line no-await-in-loop
      await rollbackReservedStock(reserved);
      return {
        ok: false,
        statusCode: 409,
        message: `Insufficient stock for ${doc.name || 'product'}`,
        reserved: [],
      };
    }

    reserved.push({ productId: pid, quantity: qty, hasMgmtQty });
  }

  return { ok: true, reserved };
}

async function rollbackReservedStock(reserved) {
  if (!Array.isArray(reserved) || reserved.length === 0) return;
  for (const entry of reserved) {
    try {
      const oid = new mongoose.Types.ObjectId(entry.productId);
      const inc = entry.hasMgmtQty
        ? { stock: entry.quantity, 'management.inventory.stockQuantity': entry.quantity }
        : { stock: entry.quantity };
      // eslint-disable-next-line no-await-in-loop
      await ProductModel.updateOne({ _id: oid }, { $inc: inc });
    } catch (e) {
      console.error('[orderInventory] Rollback stock failed:', entry, e);
    }
  }
}

/**
 * Restore stock for a cancelled order exactly once.
 * Uses an atomic `stockRestoredAt` claim on the order document AND checks
 * `stockAdjustedAt` so orders whose stock was never deducted cannot inflate inventory.
 */
async function restoreStockForCancelledOrderOnce(db, orderId) {
  if (!db || !orderId) return { ok: false, restored: false, reason: 'missing_args' };
  const nowIso = new Date().toISOString();
  const ordersCol = db.collection('orders');

  const claimed = await ordersCol.findOneAndUpdate(
    {
      _id: orderId,
      status: 'cancelled',
      stockAdjustedAt: { $exists: true, $ne: null },
      stockRestoredAt: { $exists: false },
    },
    { $set: { stockRestoredAt: nowIso } },
    { returnDocument: 'before' },
  );

  const orderDoc = claimed?.value || (claimed && claimed._id ? claimed : null);
  if (!orderDoc) {
    return { ok: true, restored: false, reason: 'already_restored_or_not_deducted' };
  }

  const itemsArr = Array.isArray(orderDoc.items) ? orderDoc.items : [];
  const restockMap = new Map();
  for (const it of itemsArr) {
    const pid = String(it?.productId || '').trim();
    const qty = Math.max(0, Number(it?.quantity ?? 0) || 0);
    if (!pid || qty <= 0 || !mongoose.Types.ObjectId.isValid(pid)) continue;
    restockMap.set(pid, (restockMap.get(pid) || 0) + qty);
  }

  const restoredItems = [];
  try {
    for (const [pid, qty] of restockMap.entries()) {
      const oid = new mongoose.Types.ObjectId(pid);
      // eslint-disable-next-line no-await-in-loop
      const prod = await ProductModel.findById(oid).select({ 'management.inventory.stockQuantity': 1 }).lean();
      const hasMgmtQty = prod?.management?.inventory && typeof prod.management.inventory.stockQuantity === 'number';
      const inc = hasMgmtQty
        ? { stock: qty, 'management.inventory.stockQuantity': qty }
        : { stock: qty };
      // eslint-disable-next-line no-await-in-loop
      await ProductModel.updateOne({ _id: oid }, { $inc: inc });
      restoredItems.push({ productId: pid, quantity: qty, hasMgmtQty });
    }
    return { ok: true, restored: true, restoredItems };
  } catch (err) {
    // Compensate partial restock and release claim so retry can succeed cleanly.
    for (const entry of restoredItems) {
      try {
        const oid = new mongoose.Types.ObjectId(entry.productId);
        const inc = entry.hasMgmtQty
          ? { stock: -entry.quantity, 'management.inventory.stockQuantity': -entry.quantity }
          : { stock: -entry.quantity };
        // eslint-disable-next-line no-await-in-loop
        await ProductModel.updateOne({ _id: oid }, { $inc: inc });
      } catch (_e) {
        // best-effort
      }
    }
    try {
      await ordersCol.updateOne({ _id: orderId }, { $unset: { stockRestoredAt: '' } });
    } catch (_e2) {
      // best-effort
    }
    return { ok: false, restored: false, error: err };
  }
}

module.exports = {
  isProductPublicAndActive,
  getEffectiveStock,
  validateOrderItems,
  reserveStockForItems,
  rollbackReservedStock,
  restoreStockForCancelledOrderOnce,
};
