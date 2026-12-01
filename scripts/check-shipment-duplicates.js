/**
 * Read-only check for duplicate Shipment records per order.
 * shipments.order has a unique index; if duplicates already exist the index
 * build will fail. Run this BEFORE deploying:
 *   node scripts/check-shipment-duplicates.js
 *
 * Prints duplicate order ids + counts. Does NOT modify data — resolve
 * duplicates manually (keep the earliest record, re-point or remove others).
 */
const mongoose = require('mongoose');

async function main() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) {
    console.error('Set MONGODB_URI to the target database (read-only check).');
    process.exit(1);
  }
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  const dups = await db.collection('shipments').aggregate([
    { $group: { _id: '$order', count: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();

  if (!dups.length) {
    console.log('OK: no duplicate shipments per order.');
  } else {
    console.log(`FOUND ${dups.length} order(s) with duplicate shipments:`);
    for (const d of dups) console.log(`  order=${d._id} count=${d.count} shipmentIds=${d.ids.join(',')}`);
    console.log('\nResolve manually before relying on the unique index.');
    process.exitCode = 2;
  }
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
