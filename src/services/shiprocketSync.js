const cron = require('node-cron');
const mongoose = require('mongoose');
const { Shipment } = require('../models/shipment');
const { Order } = require('../models/order');
const { isShiprocketEnabled, trackByAwb, getShiprocketOrderDetails, extractAwbInfo } = require('./shiprocket.service');
const { normalizeShiprocketStatus, isForwardOrEqual, SHIPMENT_TO_ORDER_STATUS } = require('./shiprocketStatus');

// ========== CONFIGURATION ==========
const CONFIG = {
  CRON_INTERVAL: '*/1 * * * *', // Every 1 minute
  MAX_RETRIES: 3,
  RETRY_DELAY_BASE: 1000, // 1 second
  RATE_LIMIT_PER_MINUTE: 30,
  LOCK_TIMEOUT_MS: 55000, // 55 seconds (cron runs every 60s)
};

// ========== STATE ==========
let isCronRunning = false;
let lastCronStart = null;
const apiCallHistory = new Map();

// ========== RATE LIMITING ==========
function checkRateLimit(key) {
  const now = Date.now();
  const lastCall = apiCallHistory.get(key);
  const minDelay = (60 * 1000) / CONFIG.RATE_LIMIT_PER_MINUTE; // 2 seconds between calls

  if (lastCall && (now - lastCall) < minDelay) {
    return false;
  }

  apiCallHistory.set(key, now);

  // Clean old entries
  apiCallHistory.forEach((timestamp, k) => {
    if (now - timestamp > 60000) apiCallHistory.delete(k);
  });

  return true;
}

// ========== RETRY SYSTEM ==========
async function withRetry(operation, context) {
  for (let attempt = 1; attempt <= CONFIG.MAX_RETRIES; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const status = error?.response?.status;
      const isRetryable = status === 429 ||
                         (status >= 500 && status < 600) ||
                         error.code === 'ECONNRESET' ||
                         error.code === 'ETIMEDOUT' ||
                         error.code === 'ECONNABORTED';

      if (!isRetryable || attempt === CONFIG.MAX_RETRIES) {
        throw error;
      }

      const delay = CONFIG.RETRY_DELAY_BASE * Math.pow(2, attempt - 1);
      console.log(`[CRON] Retry ${attempt}/${CONFIG.MAX_RETRIES} for ${context} in ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// ========== API CALLS ==========
// Token management, caching, expiry and auth-retry are handled centrally by
// shiprocket.service.js (shiprocketRequest) — no duplicate login here.

async function getStatusByAWB(awb) {
  return withRetry(async () => {
    const data = await trackByAwb(awb);

    const trackData = data?.tracking_data?.shipment_track?.[0];
    const activities = data?.tracking_data?.shipment_track_activities;

    if (!trackData?.current_status) {
      return null;
    }

    const status = trackData.current_status;
    const adminStatus = activities?.[0]?.['sr-status-label'] || status;

    return { status, adminStatus, source: 'awb' };
  }, `AWB:${awb}`);
}

async function getStatusByOrderId(shiprocketOrderId) {
  return withRetry(async () => {
    const orderDetails = await getShiprocketOrderDetails(shiprocketOrderId);
    const orderData = orderDetails?.data || orderDetails || {};
    if (!orderData || typeof orderData !== 'object') return null;

    const info = extractAwbInfo(orderDetails);
    const rawStatus = orderData.status || orderData.shipment_status || orderData.order_status || '';

    return {
      status: rawStatus,
      adminStatus: rawStatus,
      awbCode: info.awbNumber,
      source: 'order_id',
    };
  }, `Order:${shiprocketOrderId}`);
}

// ========== CRON LOCK ==========
function acquireCronLock() {
  const now = Date.now();

  if (isCronRunning && lastCronStart && (now - lastCronStart) < CONFIG.LOCK_TIMEOUT_MS) {
    console.log('[CRON] Previous cron still running, skipping this cycle');
    return false;
  }

  isCronRunning = true;
  lastCronStart = now;
  return true;
}

function releaseCronLock() {
  isCronRunning = false;
}

// ========== MAIN CRON JOB ==========
if (isShiprocketEnabled()) {
  cron.schedule(CONFIG.CRON_INTERVAL, async () => {
    // Skip quietly while the database is disconnected.
    if (mongoose.connection.readyState !== 1) return;
    if (!acquireCronLock()) return;

    const startTime = Date.now();

    try {
      // Fetch only pending orders (optimization: exclude final states)
      const orders = await Order.find({
        status: { $nin: ['delivered', 'cancelled', 'returned'] }
      }).select('orderNumber status shiprocket adminStatus').sort({ updatedAt: 1 }).limit(100);

      if (orders.length === 0) {
        return;
      }

      let synced = 0;
      let failed = 0;
      let skipped = 0;
      let awbDiscovered = 0;

      for (const order of orders) {
        try {
          // Rate limit check
          if (!checkRateLimit(`order:${order._id}`)) {
            skipped++;
            continue;
          }

          // Find shipment
          const shipment = await Shipment.findOne({ order: order._id })
            .select('awbNumber shiprocketOrderId status');

          let trackingResult = null;

          // Method 1: AWB tracking
          if (shipment?.awbNumber) {
            if (checkRateLimit(`awb:${shipment.awbNumber}`)) {
              trackingResult = await getStatusByAWB(shipment.awbNumber);
            }
          }

          // Method 2: Order ID fallback
          if (!trackingResult && shipment?.shiprocketOrderId) {
            if (checkRateLimit(`oid:${shipment.shiprocketOrderId}`)) {
              trackingResult = await getStatusByOrderId(shipment.shiprocketOrderId);

              // Auto-discover AWB
              if (trackingResult?.awbCode && !shipment.awbNumber) {
                await Shipment.updateOne(
                  { _id: shipment._id },
                  { $set: { awbNumber: trackingResult.awbCode } }
                );
                awbDiscovered++;
              }
            }
          }

          if (!trackingResult) {
            failed++;
            continue;
          }

          const normalizedStatus = normalizeShiprocketStatus(trackingResult.status);
          if (!normalizedStatus) {
            skipped++;
            continue;
          }

          // Skip regressions / terminal states
          if (!isForwardOrEqual(order.status, normalizedStatus) && order.status !== normalizedStatus) {
            skipped++;
            continue;
          }
          if (normalizedStatus === order.status) {
            continue;
          }

          // Order status only advances through order-eligible mappings —
          // return-leg intermediate stages must not write invalid order
          // statuses (e.g. 'return_initiated' is not an Order enum value).
          const orderStatus = SHIPMENT_TO_ORDER_STATUS[normalizedStatus];
          if (orderStatus) {
            await Order.updateOne(
              { _id: order._id },
              {
                $set: {
                  status: orderStatus,
                  adminStatus: trackingResult.adminStatus,
                'shiprocket.lastSyncAt': new Date(),
                'shiprocket.trackingSource': trackingResult.source,
              },
              $push: {
                statusHistory: {
                  status: orderStatus,
                  at: new Date().toISOString(),
                  source: 'shiprocket_api',
                }
              }
            }
          );
          }

          // Update shipment
          if (shipment) {
            const shipmentUpdate = {
              $set: {
                status: normalizedStatus,
                shiprocketRawStatus: String(trackingResult.status || ''),
                lastSyncAt: new Date(),
              },
            };
            if (normalizedStatus === 'shipped') shipmentUpdate.$set.shippedAt = new Date();
            if (normalizedStatus === 'delivered') shipmentUpdate.$set.deliveredAt = new Date();
            if (normalizedStatus === 'cancelled') shipmentUpdate.$set.cancelledAt = new Date();
            if (normalizedStatus === 'returned') shipmentUpdate.$set.returnedAt = new Date();

            await Shipment.updateOne({ _id: shipment._id }, shipmentUpdate);
          }

          console.log(`[CRON] ${order.orderNumber}: ${order.status} → ${normalizedStatus}`);
          synced++;

        } catch (error) {
          console.error(`[CRON] Failed ${order?.orderNumber}: ${error.message}`);
          failed++;
        }
      }

      const duration = Date.now() - startTime;
      console.log(`[CRON] ${orders.length} orders: ${synced} synced, ${failed} failed, ${skipped} skipped, ${awbDiscovered} AWBs (${duration}ms)`);

    } catch (error) {
      console.error('[CRON] Fatal error:', error.message);
    } finally {
      releaseCronLock();
    }
  });

  console.log('[CRON] Production Shiprocket sync initialized');
} else {
  console.log('[CRON] Shiprocket sync disabled — credentials not configured');
}
