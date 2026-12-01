const express = require('express');
const { authenticateAny } = require('../middleware/authAny');
const { Order } = require('../models/order');
const { Shipment } = require('../models/shipment');
const { getShiprocketOrders, isShiprocketConfigured, isShiprocketEnabled } = require('../services/shiprocket.service');
const { syncShipmentByShiprocketId, getValidShiprocketToken } = require('../services/shiprocketApi');
const { normalizeShiprocketStatus, isForwardOrEqual, SHIPMENT_TO_ORDER_STATUS } = require('../services/shiprocketStatus');

const router = express.Router();

function requireAdmin(req, res) {
  if (!req.admin) {
    res.status(403).json({ success: false, message: 'Admin access required' });
    return false;
  }
  return true;
}

// Master switch: SHIPROCKET_ENABLED=false means zero outbound Shiprocket
// calls — same contract as /api/admin/shipping/*.
function shiprocketEnabledOr503(req, res) {
  if (!isShiprocketEnabled()) {
    res.status(503).json({ success: false, code: 'SHIPROCKET_NOT_CONFIGURED', message: 'Shiprocket is disabled on the server' });
    return false;
  }
  return true;
}

// Get all Shiprocket orders and sync with local orders
router.get('/sync-all', authenticateAny, async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;

    if (!isShiprocketEnabled()) {
      return res.status(503).json({ success: false, message: 'Shiprocket is not configured or is disabled' });
    }

    console.log('[SYNC] Starting full Shiprocket sync...');

    // Get all orders from Shiprocket
    let allShiprocketOrders = [];
    let page = 0;
    let hasMore = true;

    while (hasMore) {
      const shiprocketData = await getShiprocketOrders(page, 100);
      const rows = shiprocketData?.data || shiprocketData?.orders || [];
      if (Array.isArray(rows) && rows.length > 0) {
        allShiprocketOrders = allShiprocketOrders.concat(rows);
        hasMore = rows.length === 100;
        page++;
      } else {
        hasMore = false;
      }
    }

    console.log(`[SYNC] Fetched ${allShiprocketOrders.length} orders from Shiprocket`);

    // Get all local orders
    const localOrders = await Order.find({})
      .select('orderNumber status shiprocket.orderId createdAtIso')
      .sort({ createdAt: -1 });

    console.log(`[SYNC] Found ${localOrders.length} local orders`);

    // Create order map for quick lookup
    const localOrderMap = new Map();
    localOrders.forEach(order => {
      localOrderMap.set(order.orderNumber, order);
      if (order.shiprocket?.orderId) {
        localOrderMap.set(String(order.shiprocket.orderId), order);
      }
    });

    // Sync statuses
    let updatedCount = 0;
    let syncedCount = 0;

    for (const shiprocketOrder of allShiprocketOrders) {
      const shiprocketOrderId = String(shiprocketOrder.id || '');
      // channel_order_id is our orderNumber for adhoc orders
      const shiprocketOrderNumber = String(shiprocketOrder.channel_order_id || shiprocketOrder.order_id || '');
      const shiprocketStatus = normalizeShiprocketStatus(
        shiprocketOrder.status || shiprocketOrder.shipment_status || shiprocketOrder.current_status,
      );

      // Find local order
      let localOrder = null;
      if (shiprocketOrderNumber) {
        localOrder = localOrderMap.get(shiprocketOrderNumber);
      }
      if (!localOrder && shiprocketOrderId) {
        localOrder = localOrderMap.get(shiprocketOrderId);
      }

      if (!localOrder) {
        console.log(`[SYNC] Order not found locally: ${shiprocketOrderNumber} (${shiprocketOrderId})`);
        continue;
      }

      syncedCount++;
      if (!shiprocketStatus || shiprocketStatus === localOrder.status) continue;
      if (!isForwardOrEqual(localOrder.status, shiprocketStatus) && localOrder.status !== shiprocketStatus) {
        console.log(`[SYNC] Skipping regression ${localOrder.orderNumber}: ${localOrder.status} → ${shiprocketStatus}`);
        continue;
      }

      console.log(`[SYNC] Updating ${localOrder.orderNumber}: ${localOrder.status} → ${shiprocketStatus}`);

      // Return-leg intermediate stages are shipment-only statuses — not
      // valid Order enum values; update the shipment but not the order.
      const orderStatus = SHIPMENT_TO_ORDER_STATUS[shiprocketStatus];
      if (orderStatus) {
        await Order.updateOne(
          { _id: localOrder._id },
          {
            $set: {
              status: orderStatus,
              'shiprocket.lastSyncAt': new Date(),
              'shiprocket.lastStatus': shiprocketStatus,
            },
            $push: {
              statusHistory: {
                status: orderStatus,
                at: new Date().toISOString(),
                source: 'shiprocket_sync',
              }
            }
          }
        );
      }

      // Update shipment if exists
      await Shipment.updateOne(
        { order: localOrder._id },
        {
          $set: {
            status: shiprocketStatus,
            lastSyncAt: new Date(),
          },
          $push: {
            eventHistory: {
              status: shiprocketStatus,
              at: new Date(),
              raw: { source: 'shiprocket_sync', shiprocketOrderId },
            }
          }
        }
      );

      updatedCount++;
    }

    console.log(`[SYNC] Completed: ${syncedCount} synced, ${updatedCount} updated`);

    res.json({
      success: true,
      data: {
        shiprocketOrders: allShiprocketOrders.length,
        localOrders: localOrders.length,
        synced: syncedCount,
        updated: updatedCount,
        syncedAt: new Date().toISOString()
      }
    });

  } catch (error) {
    console.error('[SYNC] Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to sync orders'
    });
  }
});

// Get order status verification
router.get('/verify-status/:orderNumber', authenticateAny, async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!shiprocketEnabledOr503(req, res)) return;

    const orderNumber = req.params.orderNumber;

    // Find local order
    const localOrder = await Order.findOne({ orderNumber })
      .select('orderNumber status shiprocket.orderId statusHistory adminStatus createdAtIso')
      .lean();

    if (!localOrder) {
      return res.status(404).json({
        success: false,
        message: 'Order not found'
      });
    }

    // Get Shiprocket status via the order's shipment (AWB / order / shipment id)
    let shiprocketStatus = null;
    let shiprocketRaw = null;
    const shipment = await Shipment.findOne({ order: localOrder._id })
      .select('awbNumber shiprocketOrderId shiprocketShipmentId status')
      .lean();

    if (shipment) {
      try {
        const result = await syncShipmentByShiprocketId({
          awbNumber: shipment.awbNumber,
          shiprocketOrderId: shipment.shiprocketOrderId || localOrder.shiprocket?.orderId,
          shiprocketShipmentId: shipment.shiprocketShipmentId,
        });
        shiprocketStatus = result?.status || null;
        shiprocketRaw = result?.adminStatus || null;
      } catch (e) {
        console.error(`[VERIFY] Shiprocket API error for ${orderNumber}:`, e.message);
      }
    }

    // Get status history
    const statusHistory = localOrder.statusHistory || [];
    const lastAdminChange = statusHistory.find(h => h.source === 'admin');
    const lastShiprocketChange = statusHistory.find(h => h.source === 'shiprocket' || h.source === 'shiprocket_api' || h.source === 'shiprocket_sync');

    res.json({
      success: true,
      data: {
        orderNumber: localOrder.orderNumber,
        currentStatus: localOrder.status,
        adminStatus: localOrder.adminStatus || null,
        shiprocketStatus,
        shiprocketRawStatus: shiprocketRaw,
        statusMatch: shiprocketStatus ? localOrder.status === shiprocketStatus : null,
        lastAdminChange: lastAdminChange ? {
          status: lastAdminChange.status,
          at: lastAdminChange.at,
          source: lastAdminChange.source
        } : null,
        lastShiprocketChange: lastShiprocketChange ? {
          status: lastShiprocketChange.status,
          at: lastShiprocketChange.at,
          source: lastShiprocketChange.source
        } : null,
        fullHistory: statusHistory.map(h => ({
          status: h.status,
          at: h.at,
          source: h.source
        })),
        createdAt: localOrder.createdAtIso
      }
    });

  } catch (error) {
    console.error('[VERIFY] Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to verify status'
    });
  }
});

// Force sync specific order immediately
router.post('/force-sync/:orderNumber', authenticateAny, async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!shiprocketEnabledOr503(req, res)) return;

    const orderNumber = req.params.orderNumber;

    // Find local order
    const localOrder = await Order.findOne({ orderNumber })
      .select('orderNumber status shiprocket.orderId statusHistory')
      .lean();

    if (!localOrder) {
      return res.status(404).json({
        success: false,
        message: 'Order not found'
      });
    }

    console.log(`[FORCE SYNC] Starting sync for order ${orderNumber}`);

    const shipment = await Shipment.findOne({ order: localOrder._id })
      .select('awbNumber shiprocketOrderId shiprocketShipmentId status')
      .lean();

    if (!shipment) {
      return res.status(400).json({
        success: false,
        message: 'No shipment found for this order'
      });
    }

    const result = await syncShipmentByShiprocketId({
      awbNumber: shipment.awbNumber,
      shiprocketOrderId: shipment.shiprocketOrderId || localOrder.shiprocket?.orderId,
      shiprocketShipmentId: shipment.shiprocketShipmentId,
    });

    const shiprocketStatus = result?.status || null;

    console.log(`[FORCE SYNC] Shiprocket status: ${shiprocketStatus}, Local status: ${localOrder.status}`);

    // Force update regardless of admin changes — but still never regress
    // terminal states and never apply unknown statuses.
    if (shiprocketStatus && shiprocketStatus !== localOrder.status) {
      const orderTerminal = ['delivered', 'cancelled', 'returned'].includes(localOrder.status);
      if (orderTerminal) {
        return res.json({
          success: true,
          data: {
            orderNumber: localOrder.orderNumber,
            currentStatus: localOrder.status,
            shiprocketStatus,
            message: 'Order is in a terminal state; status not changed',
          }
        });
      }

      console.log(`[FORCE SYNC] Updating order ${orderNumber}: ${localOrder.status} → ${shiprocketStatus}`);

      // Return-leg intermediate stages are shipment-only statuses — they are
      // not valid Order enum values and must not touch the order document.
      const orderStatus = SHIPMENT_TO_ORDER_STATUS[shiprocketStatus];
      if (orderStatus) {
        await Order.updateOne(
          { _id: localOrder._id },
          {
            $set: {
              status: orderStatus,
              adminStatus: String(result?.adminStatus || shiprocketStatus),
              'shiprocket.lastSyncAt': new Date(),
              'shiprocket.lastStatus': shiprocketStatus,
              'shiprocket.forceSynced': true,
            },
            $push: {
              statusHistory: {
                status: orderStatus,
                at: new Date().toISOString(),
                source: 'shiprocket_force_sync'
              }
            }
          }
        );
      }

      await Shipment.updateOne(
        { _id: shipment._id },
        {
          $set: {
            status: shiprocketStatus,
            lastSyncAt: new Date(),
            forceSynced: true,
          },
          $push: {
            eventHistory: {
              status: shiprocketStatus,
              at: new Date(),
              source: 'shiprocket_force_sync'
            }
          }
        }
      );

      console.log(`[FORCE SYNC] Successfully force updated order ${orderNumber} to ${shiprocketStatus}`);

      return res.json({
        success: true,
        data: {
          orderNumber: localOrder.orderNumber,
          previousStatus: localOrder.status,
          newStatus: shiprocketStatus,
          forceSynced: true,
          syncedAt: new Date().toISOString(),
          message: 'Order status force updated from Shiprocket'
        }
      });
    }

    return res.json({
      success: true,
      data: {
        orderNumber: localOrder.orderNumber,
        currentStatus: localOrder.status,
        shiprocketStatus: shiprocketStatus,
        statusMatch: shiprocketStatus ? localOrder.status === shiprocketStatus : null,
        message: shiprocketStatus
          ? 'Status already matches Shiprocket'
          : 'No Shiprocket tracking data available for this shipment'
      }
    });

  } catch (error) {
    console.error('[FORCE SYNC] Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to force sync order'
    });
  }
});

// Get Shiprocket token status
router.get('/token-status', authenticateAny, async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    if (!shiprocketEnabledOr503(req, res)) return;

    const configured = isShiprocketConfigured();
    let tokenOk = false;
    if (configured) {
      try {
        await getValidShiprocketToken();
        tokenOk = true;
      } catch (_e) {
        tokenOk = false;
      }
    }

    res.json({
      success: true,
      data: {
        configured,
        tokenOk,
        checkedAt: new Date().toISOString(),
      }
    });

  } catch (error) {
    console.error('[TOKEN STATUS] Error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to check Shiprocket token'
    });
  }
});

module.exports = router;
