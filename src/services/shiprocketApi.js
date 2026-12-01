/**
 * shiprocketApi.js — Thin facade over shiprocket.service.js
 *
 * Backward-compatible helpers for routes that need tracking/status sync.
 * All token management, retry logic, and Shiprocket API calls are handled by
 * shiprocket.service.js to avoid duplicate token caching.
 */

const {
  getShiprocketToken: _getToken,
  shiprocketRequest,
  getShiprocketOrderDetails,
  getShiprocketOrders: _getOrders,
  trackByAwb,
  trackByShipment,
  extractAwbInfo,
  invalidateToken,
} = require('./shiprocket.service');
const { normalizeShiprocketStatus } = require('./shiprocketStatus');

// Re-export getShiprocketToken as getValidShiprocketToken for backward compat
async function getValidShiprocketToken() {
  return _getToken();
}

async function getShiprocketToken() {
  return _getToken();
}

// Get order status from Shiprocket API using shipment ID
async function getShiprocketOrderStatus(shipmentId) {
  const data = await trackByShipment(shipmentId);
  return data;
}

// Get all orders from Shiprocket
async function getShiprocketOrders(page = 0, limit = 100) {
  return _getOrders(page, limit);
}

/**
 * Sync order status from Shiprocket API using AWB with retry mechanism.
 * Returns { status, adminStatus, trackingData, lastUpdated } or null.
 */
async function syncOrderFromShiprocket(awbNumber, retryCount = 0) {
  const maxRetries = 3;
  const baseDelay = 1000;

  try {
    const data = await trackByAwb(awbNumber);

    // Prefer the canonical label fields; fall back through the documented
    // response shapes (tracking_data.shipment_track[0].current_status, then
    // top-level status fields).
    let rawStatus = '';
    try {
      const trackData = data?.tracking_data?.shipment_track?.[0];
      rawStatus = String(trackData?.current_status || '').trim();
    } catch (_e) {
      rawStatus = '';
    }
    if (!rawStatus) {
      rawStatus = String(
        data?.shipment_status
        || data?.current_status
        || data?.status
        || data?.tracking_data?.shipment_status
        || '',
      ).trim();
    }

    // sr-status-label of the latest scan activity is the best admin-facing label.
    let adminStatus = '';
    try {
      const activities = data?.tracking_data?.shipment_track_activities;
      if (Array.isArray(activities) && activities.length > 0) {
        adminStatus = String(activities[0]?.['sr-status-label'] || '').trim();
      }
    } catch (_e) {
      adminStatus = '';
    }
    if (!adminStatus) adminStatus = rawStatus;

    const normalized = normalizeShiprocketStatus(rawStatus);
    if (!normalized) {
      console.warn(`[Shiprocket API] Unknown status "${rawStatus}" for AWB ${awbNumber} — skipping`);
      return {
        status: null,
        adminStatus,
        trackingData: data,
        lastUpdated: new Date(),
      };
    }

    return {
      status: normalized,
      adminStatus,
      trackingData: data,
      lastUpdated: new Date(),
    };
  } catch (error) {
    console.error(`[Shiprocket] Sync failed for AWB ${awbNumber}:`, error.response?.data || error.message);

    const status = error?.response?.status;
    const retryable = status === 429 || (status >= 500 && status < 600) || error.code === 'ECONNABORTED' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT';

    // Retry logic with exponential backoff (retryable errors only)
    if (retryable && retryCount < maxRetries) {
      const delay = baseDelay * Math.pow(2, retryCount);
      console.log(`[Shiprocket] Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return syncOrderFromShiprocket(awbNumber, retryCount + 1);
    }

    console.error(`[Shiprocket] Max retries reached for AWB ${awbNumber}`);
    return null;
  }
}

/**
 * Sync status for a shipment that may only have a Shiprocket order/shipment id
 * (no AWB yet). Uses orders/show and falls back to shipment tracking.
 */
async function syncShipmentByShiprocketId({ awbNumber, shiprocketOrderId, shiprocketShipmentId }) {
  if (awbNumber) {
    const byAwb = await syncOrderFromShiprocket(awbNumber);
    if (byAwb) return byAwb;
  }
  if (shiprocketOrderId) {
    try {
      const details = await getShiprocketOrderDetails(shiprocketOrderId);
      const info = extractAwbInfo(details);
      const orderData = details?.data || details || {};
      const rawStatus = String(orderData.status || orderData.shipment_status || orderData.order_status || '').trim();
      const normalized = normalizeShiprocketStatus(rawStatus);
      return {
        status: normalized,
        adminStatus: rawStatus,
        trackingData: details,
        awbDiscovered: info.awbNumber || null,
        lastUpdated: new Date(),
      };
    } catch (e) {
      console.error('[Shiprocket] Order-details sync failed:', e?.response?.data || e.message);
    }
  }
  if (shiprocketShipmentId) {
    try {
      const data = await trackByShipment(shiprocketShipmentId);
      const trackData = data?.tracking_data?.shipment_track?.[0];
      const rawStatus = String(trackData?.current_status || data?.status || '').trim();
      const normalized = normalizeShiprocketStatus(rawStatus);
      return {
        status: normalized,
        adminStatus: rawStatus,
        trackingData: data,
        lastUpdated: new Date(),
      };
    } catch (e) {
      console.error('[Shiprocket] Shipment tracking sync failed:', e?.response?.data || e.message);
    }
  }
  return null;
}

module.exports = {
  getShiprocketToken,
  getValidShiprocketToken,
  getShiprocketOrderStatus,
  getShiprocketOrders,
  syncOrderFromShiprocket,
  syncShipmentByShiprocketId,
  invalidateToken,
};
