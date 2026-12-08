/**
 * Shared helpers for merging admin product-management payloads into the
 * stored `management` blob. Used by both the product editor routes
 * (simple-products.js) and the generic admin product update route
 * (admin-products.js) so no write path can silently wipe nested data.
 */

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Deep-merge `override` onto `base`. `undefined` means "not provided" and keeps
 * the base value; every other value — including null, false, 0 and [] — is an
 * intentional value and replaces the base. Plain objects merge recursively so
 * partially populated sections never wipe sibling keys.
 */
function mergeDefined(base, override) {
    if (override === undefined) return base;
    if (isPlainObject(base) && isPlainObject(override)) {
        const out = { ...base };
        for (const key of Object.keys(override)) {
            out[key] = mergeDefined(out[key], override[key]);
        }
        return out;
    }
    return override;
}

/** Union two inventory history arrays by entry id; existing entries win ties. */
function unionHistoryById(existing, incoming) {
    const a = Array.isArray(existing) ? existing : [];
    const b = Array.isArray(incoming) ? incoming : [];
    const seen = new Set();
    const out = [];
    for (const entry of [...a, ...b]) {
        const id = entry && typeof entry === 'object' ? String(entry.id || '') : '';
        const key = id || JSON.stringify(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(entry);
    }
    return out;
}

/**
 * Merge incoming admin form values (or a raw management blob — the section
 * shape is identical) over the stored management blob.
 * - Keys absent (undefined) in the payload keep their stored value, so
 *   omitted fields are never treated as deletions.
 * - inventory.history is union-merged by id so concurrent stock adjustments
 *   are not lost when two editors save.
 * - Explicit null/false/0/[] values are honoured as intentional edits.
 * - `_meta`/`_concurrency` keys echoed back by older clients are stripped.
 */
function mergeManagementValues(existingManagement, incomingValues) {
    const clean = { ...(incomingValues || {}) };
    delete clean._meta;
    delete clean._concurrency;
    const merged = mergeDefined(isPlainObject(existingManagement) ? existingManagement : {}, clean);
    const existingHistory = isPlainObject(existingManagement) ? existingManagement.inventory?.history : undefined;
    const incomingHistory = clean.inventory?.history;
    if (Array.isArray(existingHistory) || Array.isArray(incomingHistory)) {
        merged.inventory = {
            ...(isPlainObject(merged.inventory) ? merged.inventory : {}),
            history: unionHistoryById(existingHistory, incomingHistory),
        };
    }
    return merged;
}

module.exports = { isPlainObject, mergeDefined, unionHistoryById, mergeManagementValues };
