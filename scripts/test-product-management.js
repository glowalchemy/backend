/**
 * Product management hydration/write-protection regression tests.
 * Real MongoDB (mongodb-memory-server) + real express routes.
 * NO production data is touched.
 *
 * Run: node scripts/test-product-management.js
 */

const assert = require('assert');

process.env.JWT_SECRET = 'test-jwt-secret-' + 'y'.repeat(48);
process.env.NODE_ENV = 'test';
// Dummy storage config — required at module load; no real S3/B2 calls are made.
process.env.AWS_ACCESS_KEY_ID = 'test-key-id';
process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_ENDPOINT = 'https://s3.example.test';
process.env.AWS_S3_BUCKET = 'test-bucket';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const express = require('express');
const jwt = require('jsonwebtoken');
const { AdminModel } = require('../src/models/admin');
const { CategoryModel } = require('../src/models/category');
const productsRouter = require('../src/routes/simple-products');
const adminProductsRouter = require('../src/routes/admin-products');

const JWT_SECRET = process.env.JWT_SECRET;
let server;
let baseUrl;
let mongo;
let adminToken = '';
let pass = 0;
let fail = 0;

const PARENT_CAT = new mongoose.Types.ObjectId();
const SUB_CAT = new mongoose.Types.ObjectId();

async function api(method, path, { body, token } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const resp = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
  let json = null;
  try { json = await resp.json(); } catch (_e) { /* empty */ }
  return { status: resp.status, json };
}

function check(name, cond, extra) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${extra ? ' — ' + extra : ''}`); }
}

/** Minimal valid admin form values; override per scenario. */
function makeValues(overrides = {}) {
  const o = overrides;
  return {
    basic: {
      name: o.name || 'Test Product',
      slug: o.slug || 'test-product',
      slugMode: 'custom',
      shortDescription: o.shortDescription ?? 'A test product',
      descriptionHtml: '',
      categoryIds: [String(PARENT_CAT)],
      subCategoryId: String(SUB_CAT),
      brand: 'TEST BRAND',
      status: o.status || 'draft',
      visibility: o.visibility || 'private',
    },
    pricing: { originalPrice: 500, sellingPrice: 399, taxClass: 'gst', taxRatePercent: 18 },
    inventory: {
      sku: 'TEST-SKU-1',
      stockQuantity: 25,
      lowStockThreshold: 5,
      stockStatus: 'in_stock',
      allowBackorders: false,
      history: o.history || [],
    },
    media: { images: o.images || [], thumbnailId: null },
    colorVariants: o.colorVariants || [],
    attributes: o.attributes || { sets: [], variants: [], sizeGuideImageUrl: '' },
    seo: { metaTitle: '', metaDescription: '', metaKeywords: [] },
    shipping: o.shipping || { weightKg: 0, dimensionsCm: { length: 0, width: 0, height: 0 }, shippingClass: 'Standard', freeShipping: false, codAvailable: true, codCharge: 0, shippingCharge: 0 },
    marketing: { featured: false, saleBadge: false, scheduleSale: { enabled: false, startDate: '', endDate: '' }, couponEligible: true, relatedProductIds: [], upsellProductIds: [] },
    details: o.details || { technicalSpecs: [{ key: 'HSN', value: '3304' }], warrantyInfo: '', returnPolicy: '', customFields: [] },
    salePage: { enabled: false, bannerText: '', priorityOrder: 0, countdownEnd: '' },
    ...o.extra,
  };
}

async function insertProduct(doc) {
  const col = mongoose.connection.db.collection('products');
  const _id = doc._id || new mongoose.Types.ObjectId();
  await col.insertOne({ _id, createdAt: new Date(), updatedAt: new Date(), ...doc });
  return String(_id);
}

async function getDoc(id) {
  return mongoose.connection.db.collection('products').findOne({ _id: new mongoose.Types.ObjectId(id) });
}

(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'glowalchemy_product_test' });

  const app = express();
  app.use(express.json());
  app.use('/api/products', productsRouter);
  app.use('/api/admin/products', adminProductsRouter);
  await new Promise((r) => { server = app.listen(0, r); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Fixtures: categories + admin
  await CategoryModel.collection.insertMany([
    { _id: PARENT_CAT, name: 'Parent Cat', parentId: null, order: 1, active: true, productCount: 0 },
    { _id: SUB_CAT, name: 'Sub Cat', parentId: String(PARENT_CAT), order: 1, active: true, productCount: 0 },
  ]);
  const admin = await AdminModel.create({
    firstName: 'Test', lastName: 'Admin', email: 'admin@test.dev',
    password: 'password123', active: true,
  });
  adminToken = jwt.sign({ id: String(admin._id), type: 'admin' }, JWT_SECRET);

  // ---------- Scenario fixtures ----------
  // 1. No management at all (qa-test-product analogue), inactive
  const noMgmtId = await insertProduct({
    slug: 'no-management-product', sku: 'NOMGMT-1', name: 'No Management Product',
    price: 1499, stock: 10, status: 'inactive', category: String(PARENT_CAT),
    image: '', originalPrice: 0, visibility: undefined,
  });
  // 2. Partial management (rosemary analogue): missing details/colorVariants,
  //    pricing lacks taxClass, inventory lacks stockStatus/threshold/history
  const partialMgmtId = await insertProduct({
    slug: 'partial-product', sku: 'PARTIAL-1', name: 'Partial Product',
    price: 299, originalPrice: 349, stock: 30, status: 'active', visibility: 'public',
    category: String(PARENT_CAT),
    management: {
      basic: { name: 'Partial Product', slug: 'partial-product', categoryIds: [String(PARENT_CAT)], subCategoryId: String(SUB_CAT), status: 'active', visibility: 'public', brand: 'BRAND' },
      pricing: { originalPrice: 349, sellingPrice: 299 },
      inventory: { sku: 'PARTIAL-1', stockQuantity: 30 },
      media: { images: [] },
      attributes: { sets: [{ id: 's1', name: 'Size', values: ['100ml'], useForVariants: false }], variants: [] },
      seo: { metaTitle: 'Partial', metaDescription: 'desc', metaKeywords: [] },
      shipping: { weightKg: 0.2, dimensionsCm: { length: 1, width: 1, height: 1 }, shippingClass: 'Standard' },
      marketing: { featured: false },
    },
  });
  // 3. Complete management + conflicting top-level stock (37 vs 40)
  const conflictId = await insertProduct({
    slug: 'conflict-product', sku: 'CONFLICT-1', name: 'Conflict Product',
    price: 249, originalPrice: 299, stock: 37, status: 'active', visibility: 'public',
    category: String(PARENT_CAT),
    management: {
      basic: { name: 'Conflict Product', slug: 'conflict-product', categoryIds: [String(PARENT_CAT)], subCategoryId: String(SUB_CAT), status: 'active', visibility: 'public' },
      pricing: { originalPrice: 299, sellingPrice: 249, taxClass: 'gst', taxRatePercent: 18 },
      inventory: { sku: 'CONFLICT-1', stockQuantity: 40, lowStockThreshold: 5, stockStatus: 'in_stock', allowBackorders: false, history: [{ id: 'h1', at: '2026-01-01', user: 'Admin', reason: 'init', delta: 40, resultingStock: 40 }] },
      media: { images: [{ id: 'img1', url: '/api/upload/file/a.png', alt: 'a' }], thumbnailId: 'img1' },
      attributes: { sets: [{ id: 's1', name: 'Size', values: ['250ml'], useForVariants: false }], variants: [] },
      seo: { metaTitle: '', metaDescription: '', metaKeywords: [] },
      shipping: { weightKg: 0.3, dimensionsCm: { length: 5, width: 5, height: 10 }, shippingClass: 'Standard', freeShipping: false, codAvailable: true, codCharge: 0, shippingCharge: 0 },
      marketing: { featured: true },
      details: { technicalSpecs: [{ key: 'HSN', value: '3304' }], warrantyInfo: 'w', returnPolicy: 'r', customFields: [] },
      salePage: { enabled: false, bannerText: '', priorityOrder: 0, countdownEnd: '' },
    },
  });
  // 4. Draft/private complete product
  const draftId = await insertProduct({
    slug: 'draft-private-product', sku: 'DRAFT-1', name: 'Draft Private',
    price: 349, originalPrice: 599, stock: 100, status: 'draft', visibility: 'private',
    category: String(PARENT_CAT),
    management: {
      basic: { name: 'Draft Private', slug: 'draft-private-product', categoryIds: [String(PARENT_CAT)], subCategoryId: String(SUB_CAT), status: 'draft', visibility: 'private', brand: 'GLOW' },
      pricing: { originalPrice: 599, sellingPrice: 349, taxClass: 'gst', taxRatePercent: 18 },
      inventory: { sku: 'DRAFT-1', stockQuantity: 100, lowStockThreshold: 5, stockStatus: 'in_stock', allowBackorders: false, history: [] },
      media: { images: [], thumbnailId: null },
      attributes: { sets: [], variants: [] },
      seo: { metaTitle: '', metaDescription: '', metaKeywords: [] },
      shipping: { weightKg: 0, dimensionsCm: { length: 0, width: 0, height: 0 }, shippingClass: 'Standard', freeShipping: false, codAvailable: true, codCharge: 0, shippingCharge: 0 },
      marketing: { featured: false },
      details: { technicalSpecs: [], warrantyInfo: '', returnPolicy: '', customFields: [] },
      salePage: { enabled: false },
    },
  });
  // 5. Divergent top-level vs management figures: stock 37/40,
  //    originalPrice 0/224, price 199/249. Only basic/pricing/inventory
  //    sections are actually stored.
  const divergentId = await insertProduct({
    slug: 'divergent-product', sku: 'DIV-1', name: 'Divergent Product',
    price: 199, originalPrice: 0, stock: 37, status: 'active', visibility: 'public',
    category: String(PARENT_CAT),
    management: {
      basic: { name: 'Divergent Product', slug: 'divergent-product', categoryIds: [String(PARENT_CAT)], status: 'active', visibility: 'public' },
      pricing: { originalPrice: 224, sellingPrice: 249, taxClass: 'gst', taxRatePercent: 18 },
      inventory: { sku: 'DIV-1', stockQuantity: 40, lowStockThreshold: 5, stockStatus: 'in_stock', allowBackorders: false, history: [] },
    },
  });

  // ================= AUTH =================
  let r = await api('GET', `/api/products/${conflictId}/management`);
  check('auth: no token -> 401', r.status === 401, `got ${r.status}`);
  const userToken = jwt.sign({ id: 'x', type: 'user' }, JWT_SECRET);
  r = await api('GET', `/api/products/${conflictId}/management`, { token: userToken });
  check('auth: user token -> 403', r.status === 403, `got ${r.status}`);
  r = await api('GET', `/api/products/${conflictId}/management`, { token: 'garbage' });
  check('auth: expired/invalid token -> 401', r.status === 401, `got ${r.status}`);

  // ================= GET NORMALIZATION =================
  r = await api('GET', `/api/products/${noMgmtId}/management`, { token: adminToken });
  check('GET no-management: 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const nm = r.json || {};
  check('GET no-management: name from top-level', nm.basic?.name === 'No Management Product', JSON.stringify(nm.basic?.name));
  check('GET no-management: sku from top-level', nm.inventory?.sku === 'NOMGMT-1');
  check('GET no-management: stock from top-level', nm.inventory?.stockQuantity === 10);
  check('GET no-management: price from top-level', nm.pricing?.sellingPrice === 1499);
  check('GET no-management: inactive -> archived (not active)', nm.basic?.status === 'archived', nm.basic?.status);
  check('GET no-management: missing visibility -> private (not public)', nm.basic?.visibility === 'private', nm.basic?.visibility);
  check('GET no-management: slug mirrored', nm.basic?.slug === 'no-management-product');
  check('GET no-management: categoryIds from top-level', Array.isArray(nm.basic?.categoryIds) && nm.basic.categoryIds[0] === String(PARENT_CAT));
  check('GET no-management: _meta.updatedAt present', !!(nm._meta && nm._meta.updatedAt));
  check('GET no-management: storedSections empty', Array.isArray(nm._meta?.storedSections) && nm._meta.storedSections.length === 0, JSON.stringify(nm._meta?.storedSections));

  r = await api('GET', `/api/products/${partialMgmtId}/management`, { token: adminToken });
  const pm = r.json || {};
  check('GET partial: management values preserved', pm.pricing?.sellingPrice === 299 && pm.inventory?.stockQuantity === 30);
  check('GET partial: top-level fills originalPrice', pm.pricing?.originalPrice === 349);
  check('GET partial: status active preserved', pm.basic?.status === 'active');
  check('GET partial: visibility public preserved', pm.basic?.visibility === 'public');

  r = await api('GET', `/api/products/${conflictId}/management`, { token: adminToken });
  const cm = r.json || {};
  check('GET conflict: management stock wins for editing (40)', cm.inventory?.stockQuantity === 40, String(cm.inventory?.stockQuantity));
  check('GET conflict: stock conflict reported', Array.isArray(cm._meta?.conflicts) && cm._meta.conflicts.some(c => c.field === 'stock'), JSON.stringify(cm._meta?.conflicts));
  check('GET conflict: sellingPrice matches (no price conflict)', !(cm._meta?.conflicts || []).some(c => c.field === 'price'));

  r = await api('GET', `/api/products/${draftId}/management`, { token: adminToken });
  const dm = r.json || {};
  check('GET draft/private: status draft preserved', dm.basic?.status === 'draft');
  check('GET draft/private: visibility private preserved', dm.basic?.visibility === 'private');

  const divGet = await api('GET', `/api/products/${divergentId}/management`, { token: adminToken });
  const dgm = divGet.json || {};
  check('GET divergent: storedSections = real sections only',
    JSON.stringify([...(dgm._meta?.storedSections || [])].sort()) === JSON.stringify(['basic', 'inventory', 'pricing']),
    JSON.stringify(dgm._meta?.storedSections));
  check('GET divergent: stock/originalPrice/price conflicts reported',
    ['stock', 'originalPrice', 'price'].every(f => (dgm._meta?.conflicts || []).some(c => c.field === f)),
    JSON.stringify(dgm._meta?.conflicts));

  // ================= PUT WRITE PROTECTION =================
  // 5. Concurrent modification -> 409
  const staleToken = (await getDoc(conflictId)).updatedAt.toISOString();
  // Simulate concurrent change: bump updatedAt directly
  await mongoose.connection.db.collection('products').updateOne({ _id: new mongoose.Types.ObjectId(conflictId) }, { $set: { stock: 41, updatedAt: new Date(Date.now() + 5000) } });
  r = await api('PUT', `/api/products/${conflictId}`, { token: adminToken, body: { values: makeValues({ slug: 'conflict-product', status: 'active', visibility: 'public' }), expectedUpdatedAt: staleToken } });
  check('PUT stale token -> 409', r.status === 409, `got ${r.status} ${JSON.stringify(r.json).slice(0, 160)}`);
  const afterConflict = await getDoc(conflictId);
  check('PUT 409: no write happened (stock still 41)', afterConflict.stock === 41);

  // 6. Fresh token -> 200 and merged write
  const fresh = await api('GET', `/api/products/${conflictId}/management`, { token: adminToken });
  const freshToken = fresh.json?._meta?.updatedAt;
  check('GET returns usable token', !!freshToken);
  // values omitting details/attributes/media/seo/marketing/salePage entirely
  const partialValues = makeValues({ slug: 'conflict-product', status: 'active', visibility: 'public', name: 'Conflict Product Renamed' });
  delete partialValues.details;
  delete partialValues.attributes;
  delete partialValues.media;
  delete partialValues.seo;
  delete partialValues.marketing;
  delete partialValues.salePage;
  delete partialValues.colorVariants;
  r = await api('PUT', `/api/products/${conflictId}`, { token: adminToken, body: { values: partialValues, expectedUpdatedAt: freshToken } });
  check('PUT fresh token -> 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const cd = await getDoc(conflictId);
  check('PUT merge: omitted details preserved', cd.management?.details?.warrantyInfo === 'w', JSON.stringify(cd.management?.details));
  check('PUT merge: omitted attributes preserved', Array.isArray(cd.management?.attributes?.sets) && cd.management.attributes.sets[0]?.name === 'Size');
  check('PUT merge: omitted media preserved', Array.isArray(cd.management?.media?.images) && cd.management.media.images.length === 1);
  check('PUT merge: name updated top-level + management', cd.name === 'Conflict Product Renamed' && cd.management?.basic?.name === 'Conflict Product Renamed');
  check('PUT merge: status stays active', cd.status === 'active' && cd.visibility === 'public');

  // 7. History union: incoming history entry merges with existing h1
  const valuesWithHistory = makeValues({ slug: 'conflict-product', status: 'active', visibility: 'public', name: 'Conflict Product Renamed' });
  valuesWithHistory.inventory.history = [{ id: 'h2', at: '2026-02-01', user: 'Admin', reason: 'adjust', delta: -5, resultingStock: 36 }];
  const tok2 = (await api('GET', `/api/products/${conflictId}/management`, { token: adminToken })).json?._meta?.updatedAt;
  r = await api('PUT', `/api/products/${conflictId}`, { token: adminToken, body: { values: valuesWithHistory, expectedUpdatedAt: tok2 } });
  check('PUT history union -> 200', r.status === 200, `got ${r.status}`);
  const cd2 = await getDoc(conflictId);
  const histIds = (cd2.management?.inventory?.history || []).map(h => h.id);
  check('PUT history union: h1 + h2 both present', histIds.includes('h1') && histIds.includes('h2'), JSON.stringify(histIds));

  // 8. Intentional clearing: empty images array clears image/galleryImages
  const valuesClear = makeValues({ slug: 'conflict-product', status: 'active', visibility: 'public', name: 'Conflict Product Renamed' });
  valuesClear.media = { images: [], thumbnailId: null };
  const tok3 = (await api('GET', `/api/products/${conflictId}/management`, { token: adminToken })).json?._meta?.updatedAt;
  r = await api('PUT', `/api/products/${conflictId}`, { token: adminToken, body: { values: valuesClear, expectedUpdatedAt: tok3 } });
  check('PUT intentional clear -> 200', r.status === 200, `got ${r.status}`);
  const cd3 = await getDoc(conflictId);
  check('PUT clear: image emptied', cd3.image === '', JSON.stringify(cd3.image));
  check('PUT clear: galleryImages emptied', Array.isArray(cd3.galleryImages) && cd3.galleryImages.length === 0);

  // 9. Draft/private product: PUT preserves draft/private
  const draftValues = makeValues({ slug: 'draft-private-product', status: 'draft', visibility: 'private', name: 'Draft Private', sku: undefined });
  draftValues.inventory.sku = 'DRAFT-1';
  const tokD = (await api('GET', `/api/products/${draftId}/management`, { token: adminToken })).json?._meta?.updatedAt;
  r = await api('PUT', `/api/products/${draftId}`, { token: adminToken, body: { values: draftValues, expectedUpdatedAt: tokD } });
  check('PUT draft/private -> 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const dd = await getDoc(draftId);
  check('PUT draft/private: status draft kept', dd.status === 'draft');
  check('PUT draft/private: visibility private kept', dd.visibility === 'private');

  // 10. No-management product: PUT creates management from values, keeps inactive via archived
  const nmValues = makeValues({ slug: 'no-management-product', status: 'archived', visibility: 'private', name: 'No Management Product' });
  nmValues.inventory.sku = 'NOMGMT-1';
  const tokN = (await api('GET', `/api/products/${noMgmtId}/management`, { token: adminToken })).json?._meta?.updatedAt;
  r = await api('PUT', `/api/products/${noMgmtId}`, { token: adminToken, body: { values: nmValues, expectedUpdatedAt: tokN } });
  check('PUT no-management -> 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const nd = await getDoc(noMgmtId);
  check('PUT no-management: management blob created', !!nd.management && nd.management.basic?.name === 'No Management Product');
  check('PUT no-management: archived -> inactive preserved', nd.status === 'inactive', nd.status);

  // 11. Save-reload consistency: GET after PUT reflects saved values
  r = await api('GET', `/api/products/${conflictId}/management`, { token: adminToken });
  check('reload: name consistent', r.json?.basic?.name === 'Conflict Product Renamed');
  check('reload: media cleared consistently', Array.isArray(r.json?.media?.images) && r.json.media.images.length === 0);

  // 12. Backward compat: PUT without expectedUpdatedAt still works
  const tokX = (await api('GET', `/api/products/${draftId}/management`, { token: adminToken })).json?._meta?.updatedAt;
  const dv2 = makeValues({ slug: 'draft-private-product', status: 'draft', visibility: 'private', name: 'Draft Private V2' });
  dv2.inventory.sku = 'DRAFT-1';
  r = await api('PUT', `/api/products/${draftId}`, { token: adminToken, body: { values: dv2 } });
  check('PUT without token -> 200 (backward compat)', r.status === 200, `got ${r.status}`);

  // 13. Divergent figures: an unrelated edit must NOT overwrite divergent
  //     top-level stock/originalPrice/price with unchanged management values.
  const divTok = dgm._meta?.updatedAt;
  const divValues = makeValues({ slug: 'divergent-product', status: 'active', visibility: 'public', name: 'Divergent Product Renamed' });
  divValues.inventory.sku = 'DIV-1';
  divValues.inventory.stockQuantity = 40;    // == stored management value -> not an intentional change
  divValues.pricing.sellingPrice = 249;      // == stored management value
  divValues.pricing.originalPrice = 224;     // == stored management value
  // Mirror admin stripping: sections never stored and untouched are omitted.
  for (const k of ['media', 'attributes', 'seo', 'shipping', 'marketing', 'details', 'salePage', 'colorVariants']) delete divValues[k];
  r = await api('PUT', `/api/products/${divergentId}`, { token: adminToken, body: { values: divValues, expectedUpdatedAt: divTok } });
  check('PUT divergent unrelated edit -> 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const dv = await getDoc(divergentId);
  check('divergent: top-level stock preserved (37)', dv.stock === 37, String(dv.stock));
  check('divergent: top-level originalPrice preserved (0)', dv.originalPrice === 0, String(dv.originalPrice));
  check('divergent: top-level price preserved (199)', dv.price === 199, String(dv.price));
  check('divergent: name updated', dv.name === 'Divergent Product Renamed');
  check('divergent: management values intact', dv.management?.inventory?.stockQuantity === 40 && dv.management?.pricing?.sellingPrice === 249);
  check('divergent: omitted sections not persisted', dv.management?.details === undefined && dv.management?.attributes === undefined && dv.management?.media === undefined);

  // 14. Intentional figure change DOES write the top-level copy.
  const divTok2 = (await api('GET', `/api/products/${divergentId}/management`, { token: adminToken })).json?._meta?.updatedAt;
  const divValues2 = makeValues({ slug: 'divergent-product', status: 'active', visibility: 'public', name: 'Divergent Product Renamed' });
  divValues2.inventory.sku = 'DIV-1';
  divValues2.inventory.stockQuantity = 35;    // intentional change away from management 40
  divValues2.pricing.sellingPrice = 229;
  divValues2.pricing.originalPrice = 279;
  for (const k of ['media', 'attributes', 'seo', 'shipping', 'marketing', 'details', 'salePage', 'colorVariants']) delete divValues2[k];
  r = await api('PUT', `/api/products/${divergentId}`, { token: adminToken, body: { values: divValues2, expectedUpdatedAt: divTok2 } });
  check('PUT divergent intentional change -> 200', r.status === 200, `got ${r.status}`);
  const dvAfter = await getDoc(divergentId);
  check('divergent: intentional stock writes top-level (35)', dvAfter.stock === 35 && dvAfter.management?.inventory?.stockQuantity === 35, `top=${dvAfter.stock} mgmt=${dvAfter.management?.inventory?.stockQuantity}`);
  check('divergent: intentional price writes top-level', dvAfter.price === 229 && dvAfter.originalPrice === 279, `price=${dvAfter.price} orig=${dvAfter.originalPrice}`);

  // 15. Generic admin-products PUT must MERGE a management blob, not replace it.
  r = await api('PUT', `/api/admin/products/${partialMgmtId}`, {
    token: adminToken,
    body: {
      stock: 31,
      management: {
        pricing: { sellingPrice: 288 },
        inventory: { history: [{ id: 'adj-1', at: '2026-03-01', user: 'Admin', reason: 'restock', delta: 1, resultingStock: 31 }] },
      },
    },
  });
  check('admin-products PUT partial management -> 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const pmAfter = await getDoc(partialMgmtId);
  check('admin-products: top-level stock written', pmAfter.stock === 31, String(pmAfter.stock));
  check('admin-products: management pricing merged (sellingPrice 288, originalPrice kept 349)',
    pmAfter.management?.pricing?.sellingPrice === 288 && pmAfter.management?.pricing?.originalPrice === 349,
    JSON.stringify(pmAfter.management?.pricing));
  check('admin-products: untouched management sections preserved (attributes Size set)',
    pmAfter.management?.attributes?.sets?.[0]?.name === 'Size');
  check('admin-products: history union kept existing + new',
    (pmAfter.management?.inventory?.history || []).some(h => h.id === 'adj-1'));
  check('admin-products: management basic preserved', pmAfter.management?.basic?.name === 'Partial Product');

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  await mongoose.disconnect();
  await mongo.stop();
  server.close();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('FATAL', e);
  try { await mongoose.disconnect(); } catch (_) {}
  try { await mongo?.stop(); } catch (_) {}
  try { server?.close(); } catch (_) {}
  process.exit(1);
});
