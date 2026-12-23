import FoodSetting from "../models/FoodSetting.js";

const CACHE_MS = 10_000;
let cache = { at: 0, value: null };

const clamp = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
};

const shape = (doc) => ({
  enabled: doc?.enabled !== false,
  maxQtyPerItem: doc?.maxQtyPerItem ?? 10,
  maxItemsPerOrder: doc?.maxItemsPerOrder ?? 20,
  refundableAfterReady: doc?.refundableAfterReady === true,
  lowStockThreshold: doc?.lowStockThreshold ?? 5,
  lateAfterMinutes: doc?.lateAfterMinutes ?? 15,
  autoComplete: {
    enabled: doc?.autoComplete?.enabled === true,
    afterShowStartHours: doc?.autoComplete?.afterShowStartHours ?? 4,
  },
  updatedAt: doc?.updatedAt || null,
});

export const getFoodSettings = async ({ fresh = false } = {}) => {
  if (!fresh && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  const value = shape(await FoodSetting.findOne({ key: "food" }).lean());
  cache = { at: Date.now(), value };
  return value;
};

export const saveFoodSettings = async (body = {}, adminId = null) => {
  const current = await getFoodSettings({ fresh: true });
  const update = { updatedBy: adminId };
  if (typeof body.enabled === "boolean") update.enabled = body.enabled;
  if (typeof body.refundableAfterReady === "boolean") update.refundableAfterReady = body.refundableAfterReady;
  if (body.maxQtyPerItem !== undefined) update.maxQtyPerItem = clamp(body.maxQtyPerItem, current.maxQtyPerItem, 1, 50);
  if (body.maxItemsPerOrder !== undefined) update.maxItemsPerOrder = clamp(body.maxItemsPerOrder, current.maxItemsPerOrder, 1, 100);
  if (body.lowStockThreshold !== undefined) update.lowStockThreshold = clamp(body.lowStockThreshold, current.lowStockThreshold, 0, 1000);
  if (body.lateAfterMinutes !== undefined) update.lateAfterMinutes = clamp(body.lateAfterMinutes, current.lateAfterMinutes, 1, 240);
  if (body.autoComplete) {
    if (typeof body.autoComplete.enabled === "boolean") update["autoComplete.enabled"] = body.autoComplete.enabled;
    if (body.autoComplete.afterShowStartHours !== undefined)
      update["autoComplete.afterShowStartHours"] = clamp(body.autoComplete.afterShowStartHours, current.autoComplete.afterShowStartHours, 1, 24);
  }
  await FoodSetting.updateOne({ key: "food" }, { $set: update }, { upsert: true });
  cache = { at: 0, value: null };
  return getFoodSettings({ fresh: true });
};
