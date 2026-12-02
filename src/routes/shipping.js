const express = require('express');
const { authenticateAny } = require('../middleware/authAny');
const { ProductModel } = require('../models/product');
const {
  isShiprocketConfigured,
  isShiprocketEnabled,
  getServiceability,
  getPickupPincode,
  normalizePincode,
} = require('../services/shiprocket.service');

const router = express.Router();

// Short-lived in-memory cache so checkout pincode checks do not hammer the
// Shiprocket API. Keyed by pincode|cod|weight-bucket.
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map();

function cacheKey(pincode, cod, weight) {
  return `${pincode}|${cod ? 1 : 0}|${Math.round((Number(weight) || 0) * 10) / 10}`;
}

function getCached(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  if (hit) cache.delete(key);
  return null;
}
function setCached(key, value) {
  if (cache.size > 500) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
  cache.set(key, { at: Date.now(), value });
}

/**
 * POST /api/shipping/check
 * Body: { pincode, paymentMethod?: 'cod'|'prepaid', items?: [{productId, quantity}] }
 *
 * Validates the pincode and checks Shiprocket courier serviceability from the
 * configured pickup pincode. When `items` are supplied the chargeable weight
 * is computed server-side from product records (never trusted from client).
 */
router.post('/check', authenticateAny, async (req, res) => {
  try {
    const pincode = normalizePincode(req.body?.pincode ?? req.body?.postalCode);
    if (!pincode) {
      return res.status(400).json({ success: false, message: 'A valid 6-digit pincode is required' });
    }

    const paymentMethod = String(req.body?.paymentMethod || 'prepaid').toLowerCase();
    const wantCod = paymentMethod === 'cod';

    // Compute chargeable weight server-side from product records.
    let weightKg = 0;
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const productIds = rawItems
      .map((it) => String(it?.productId || '').trim())
      .filter(Boolean);
    if (productIds.length) {
      const { Types } = require('mongoose');
      const ids = productIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
      if (ids.length) {
        const products = await ProductModel.find({ _id: { $in: ids } }).select('weight').lean();
        const byId = new Map(products.map((p) => [String(p._id), p]));
        for (const it of rawItems) {
          const p = byId.get(String(it?.productId || '').trim());
          // Same strictness as buildPackageInfo: only positive integer
          // quantities contribute to the serviceability weight estimate.
          const qty = Number(it?.quantity);
          if (!Number.isInteger(qty) || qty <= 0) continue;
          weightKg += (Number(p?.weight ?? 0) || 0) * qty;
        }
      }
    }
    // Fallback only when items were not provided: a nominal check weight.
    if (!(weightKg > 0)) weightKg = Number(process.env.SHIPROCKET_CHECK_DEFAULT_WEIGHT || 0.5);

    const pickupPincode = getPickupPincode();
    const configured = isShiprocketEnabled() && isShiprocketConfigured() && pickupPincode;

    if (!configured) {
      // Controlled degradation: shipping check unavailable, checkout can
      // still proceed (final validation happens at shipment creation).
      return res.json({
        success: true,
        data: {
          serviceable: null,
          configured: false,
          pincode,
          message: 'Pincode serviceability check is not configured',
        },
      });
    }

    const key = cacheKey(pincode, wantCod, weightKg);
    let result = getCached(key);
    if (!result) {
      const data = await getServiceability({
        pickupPincode,
        deliveryPincode: pincode,
        weight: weightKg,
        cod: wantCod,
      });
      const couriers = Array.isArray(data?.data?.available_courier_companies)
        ? data.data.available_courier_companies
        : [];
      const etdDays = couriers
        .map((c) => Number(c.estimated_delivery_days))
        .filter((n) => Number.isFinite(n) && n > 0);
      result = {
        serviceable: couriers.length > 0,
        configured: true,
        pincode,
        cod: wantCod,
        weightKg,
        courierCount: couriers.length,
        estimatedDeliveryDays: etdDays.length ? Math.min(...etdDays) : null,
        lowestRate: couriers.length
          ? Math.min(...couriers.map((c) => Number(c.rate)).filter((n) => Number.isFinite(n)))
          : null,
        codAvailable: wantCod ? couriers.some((c) => Number(c.cod) === 1) : null,
      };
      setCached(key, result);
    }

    return res.json({ success: true, data: result });
  } catch (e) {
    console.error('[Shipping check] error:', e?.response?.data || e.message);
    // API failure must not break checkout — report as unknown.
    return res.json({
      success: true,
      data: {
        serviceable: null,
        configured: true,
        pincode: normalizePincode(req.body?.pincode ?? ''),
        message: 'Serviceability check temporarily unavailable',
      },
    });
  }
});

module.exports = router;
