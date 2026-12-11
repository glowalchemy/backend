/**
 * Idempotent Read-Only Production Public Catalog -> Persistent Local MongoDB Sync
 *
 * Usage:
 *   node scripts/sync-local-catalog.js --dry-run
 *   node scripts/sync-local-catalog.js
 *
 * Safety:
 *   - Requires GLOWALCHEMY_LOCAL=true or local MONGODB_URI (127.0.0.1 / localhost).
 *   - Fails closed if MONGODB_URI points to MongoDB Atlas or any remote host.
 *   - Imports ONLY public products, categories, and public WebP media assets.
 *   - NEVER imports customers, orders, payments, passwords, tokens, or addresses.
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const localEnvPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(localEnvPath)) {
  dotenv.config({ path: localEnvPath, override: true });
}

const mongoose = require('mongoose');
const { ProductModel } = require('../src/models/product');
const { CategoryModel } = require('../src/models/category');
const { UserModel } = require('../src/models/user');
const { AdminModel } = require('../src/models/admin');
const { isSafeKey } = require('../src/config/storage');

const LIVE_API = 'https://api.glowalchemycare.com';
const isDryRun = process.argv.includes('--dry-run');

function assertLocalMongoUri(uri) {
  const s = String(uri || '').trim();
  if (!s) throw new Error('MONGODB_URI is empty.');
  if (s.includes('mongodb+srv://') || (!s.includes('127.0.0.1') && !s.includes('localhost'))) {
    throw new Error(`FAIL-CLOSED: Refusing to sync into non-local MONGODB_URI (${s.split('@').pop()})`);
  }
}

function toRelativeMediaPath(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const m = /\/api\/upload\/file\/(.+)$/i.exec(s);
  return m ? `/api/upload/file/${m[1]}` : s;
}

function extractMediaKey(url) {
  const m = /\/api\/upload\/file\/(.+)$/i.exec(String(url || '').trim());
  if (!m) return null;
  const key = decodeURIComponent(m[1]);
  return isSafeKey(key) ? key : null;
}

async function cacheMediaAsset(cacheRoot, url) {
  const key = extractMediaKey(url);
  if (!key) return null;
  const dest = path.resolve(cacheRoot, key);
  if (!dest.startsWith(cacheRoot + path.sep)) return null;
  if (fs.existsSync(dest)) return { key, status: 'cached' };
  if (isDryRun) return { key, status: 'would_download' };

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const resp = await fetch(url);
  if (!resp.ok) {
    return { key, status: `http_${resp.status}` };
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return { key, status: 'downloaded', bytes: buf.length };
}

async function syncTargetDb(uri, { products, categories, cacheRoot }) {
  assertLocalMongoUri(uri);
  await mongoose.connect(uri);
  const db = mongoose.connection.db;

  let catInserted = 0;
  let catUpdated = 0;
  for (const c of categories) {
    const cid = mongoose.Types.ObjectId.isValid(c._id || c.id)
      ? new mongoose.Types.ObjectId(c._id || c.id)
      : null;
    const filter = cid ? { _id: cid } : { slug: c.slug };
    const existing = await CategoryModel.findOne(filter).lean();
    if (isDryRun) {
      if (existing) catUpdated++;
      else catInserted++;
      continue;
    }
    await CategoryModel.updateOne(
      filter,
      {
        $set: {
          name: c.name || 'Category',
          slug: c.slug || undefined,
          description: c.description || '',
          imageUrl: toRelativeMediaPath(c.imageUrl || c.image || ''),
          isActive: c.isActive !== false,
        },
        $setOnInsert: cid ? { _id: cid } : {},
      },
      { upsert: true },
    );
    if (existing) catUpdated++;
    else catInserted++;
  }

  let prodInserted = 0;
  let prodUpdated = 0;
  const mediaResults = [];
  const nowIso = new Date().toISOString();

  for (const p of products) {
    const pid = mongoose.Types.ObjectId.isValid(p._id || p.id)
      ? new mongoose.Types.ObjectId(p._id || p.id)
      : null;
    const filter = pid ? { _id: pid } : { sku: p.sku };
    const existing = await db.collection('products').findOne(filter);

    if (p.image) mediaResults.push(await cacheMediaAsset(cacheRoot, p.image));
    if (Array.isArray(p.galleryImages)) {
      for (const g of p.galleryImages) {
        mediaResults.push(await cacheMediaAsset(cacheRoot, g));
      }
    }

    if (isDryRun) {
      if (existing) prodUpdated++;
      else prodInserted++;
      continue;
    }

    const doc = {
      name: p.name,
      slug: p.slug,
      sku: p.sku || `SKU-${String(p._id || p.id).slice(-6)}`,
      price: Number(p.price ?? 0) || 0,
      mrp: Number(p.mrp ?? p.originalPrice ?? p.price ?? 0) || 0,
      originalPrice: Number(p.originalPrice ?? p.mrp ?? p.price ?? 0) || 0,
      stock: Number(p.stock ?? 0) || 0,
      status: 'active',
      isPublic: true,
      featured: Boolean(p.featured),
      freeShipping: Boolean(p.freeShipping),
      shippingCharge: Number(p.shippingCharge ?? 0) || 0,
      codAvailable: p.codAvailable !== false,
      codCharge: Number(p.codCharge ?? 0) || 0,
      weight: Number(p.weight ?? 0) || 0,
      taxRate: 18,
      category: p.category || 'Skincare',
      description: p.description || '',
      image: toRelativeMediaPath(p.image),
      galleryImages: Array.isArray(p.galleryImages)
        ? p.galleryImages.map(toRelativeMediaPath).filter(Boolean)
        : [],
      managementUpdatedAt: nowIso,
    };

    await db.collection('products').updateOne(
      filter,
      {
        $set: doc,
        $setOnInsert: {
          ...(pid ? { _id: pid } : {}),
          createdAt: p.createdAt ? new Date(p.createdAt) : new Date(nowIso),
        },
      },
      { upsert: true },
    );

    if (existing) prodUpdated++;
    else prodInserted++;
  }

  if (!isDryRun) {
    // Seed local-only QA accounts (never production customer data)
    const devCustomer = await UserModel.findOne({ email: 'testcustomer@example.com' });
    if (!devCustomer) {
      await UserModel.create({
        firstName: 'Test',
        lastName: 'Customer',
        email: 'testcustomer@example.com',
        phone: '9876543210',
        password: 'Passw0rd123!',
        isActive: true,
        emailVerified: true,
      });
    }
    const devAdmin = await AdminModel.findOne({ email: 'admin@localdev.com' });
    if (!devAdmin) {
      await AdminModel.create({
        firstName: 'Local',
        lastName: 'Admin',
        email: 'admin@localdev.com',
        password: 'AdminLocal123!',
        role: 'admin',
        isActive: true,
      });
    }
  }

  await mongoose.disconnect();
  return { uri, catInserted, catUpdated, prodInserted, prodUpdated, mediaCount: mediaResults.filter(Boolean).length };
}

async function main() {
  const cacheRoot = path.resolve(__dirname, '..', process.env.LOCAL_MEDIA_CACHE_DIR || '.local-media');
  const [prodResp, catResp] = await Promise.all([
    fetch(`${LIVE_API}/api/products?mode=public&page=1&limit=100`).then((r) => r.json()),
    fetch(`${LIVE_API}/api/categories`).then((r) => r.json()),
  ]);

  const products = Array.isArray(prodResp?.items) ? prodResp.items : [];
  const categories = Array.isArray(catResp?.data)
    ? catResp.data
    : Array.isArray(catResp)
      ? catResp
      : [];

  console.log(`Fetched live public catalog: ${products.length} products, ${categories.length} categories`);
  console.log(`Mode: ${isDryRun ? 'DRY-RUN' : 'APPLY'} | Media cache: ${cacheRoot}`);

  const targets = [
    process.env.MONGODB_URI,
    process.env.PHONEPE_SANDBOX_MONGODB_URI,
  ].filter(Boolean);

  const uniqueTargets = [...new Set(targets)];
  for (const uri of uniqueTargets) {
    const summary = await syncTargetDb(uri, { products, categories, cacheRoot });
    console.log('SYNC_SUMMARY:', JSON.stringify(summary));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
