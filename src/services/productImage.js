const { resolveAssetUrl } = require('../config/storage');

function firstImageUrl(list) {
  if (!Array.isArray(list)) return '';
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (entry && typeof entry === 'object' && typeof entry.url === 'string' && entry.url.trim()) {
      return entry.url.trim();
    }
  }
  return '';
}

function extractProductGalleryUrls(product) {
  if (!product || typeof product !== 'object') return [];
  const raw = [];
  if (Array.isArray(product.galleryImages)) {
    for (const g of product.galleryImages) {
      const s = typeof g === 'string' ? g.trim() : String(g?.url || '').trim();
      if (s) raw.push(s);
    }
  }
  if (!raw.length && Array.isArray(product.management?.media?.images)) {
    for (const m of product.management.media.images) {
      const s = String(m?.url || '').trim();
      if (s) raw.push(s);
    }
  }
  if (!raw.length && Array.isArray(product.images)) {
    for (const img of product.images) {
      const s = typeof img === 'string' ? img.trim() : String(img?.url || '').trim();
      if (s) raw.push(s);
    }
  }
  return raw;
}

function extractProductPrimaryImage(product) {
  if (!product || typeof product !== 'object') return '';

  const top = String(product.image || product.imageMedia?.url || '').trim();
  if (top) return top;

  const mediaImages = Array.isArray(product.management?.media?.images)
    ? product.management.media.images
    : [];
  const thumbId = product.management?.media?.thumbnailId ?? null;
  if (thumbId && mediaImages.length) {
    const thumb = mediaImages.find((i) => i && i.id === thumbId && typeof i.url === 'string' && i.url.trim());
    if (thumb) return thumb.url.trim();
  }
  const fromMedia = firstImageUrl(mediaImages);
  if (fromMedia) return fromMedia;

  const fromGallery = firstImageUrl(product.galleryImages);
  if (fromGallery) return fromGallery;

  const fromImages = firstImageUrl(product.images);
  if (fromImages) return fromImages;

  const variants = [
    ...(Array.isArray(product.management?.colorVariants) ? product.management.colorVariants : []),
    ...(Array.isArray(product.colorVariants) ? product.colorVariants : []),
  ];
  for (const v of variants) {
    const vImg = firstImageUrl(v?.images);
    if (vImg) return vImg;
  }

  return '';
}

function extractVariantOrProductImage(product, selectedColor) {
  if (!product || typeof product !== 'object') return '';
  const colorKey = String(selectedColor || '').trim().toLowerCase();

  if (colorKey) {
    const variants = [
      ...(Array.isArray(product.management?.colorVariants) ? product.management.colorVariants : []),
      ...(Array.isArray(product.colorVariants) ? product.colorVariants : []),
    ];
    for (const v of variants) {
      const c1 = String(v?.color || '').trim().toLowerCase();
      const c2 = String(v?.colorName || '').trim().toLowerCase();
      if (c1 === colorKey || c2 === colorKey) {
        const vImg = firstImageUrl(v?.images);
        if (vImg) return vImg;
      }
    }
  }

  return extractProductPrimaryImage(product);
}

function resolveItemImage(req, { itemImage, product, selectedColor } = {}) {
  const explicit = resolveAssetUrl(req, String(itemImage || '').trim());
  if (explicit) return explicit;
  const fallback = extractVariantOrProductImage(product, selectedColor);
  return resolveAssetUrl(req, fallback);
}

module.exports = {
  extractProductGalleryUrls,
  extractProductPrimaryImage,
  extractVariantOrProductImage,
  resolveItemImage,
};
