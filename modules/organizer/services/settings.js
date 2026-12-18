import PlatformSetting from "../../platform/model/PlatformSetting.js";
import { PLATFORM_KEY } from "../../platform/service/platform.service.js";

/** Listing fields an admin may mark as needing reapproval when changed on a live listing. */
export const REVIEWABLE_FIELDS = [
  "title",
  "description",
  "category",
  "startDateTime",
  "endDateTime",
  "venue",
  "city",
  "address",
  "ticketTypes",
  "lineup",
  "details",
  "ageLimit",
  "refundPolicy",
  "terms",
  "bannerImage",
  "galleryImages",
];

const DEFAULT_REAPPROVAL_FIELDS = [
  "title",
  "startDateTime",
  "endDateTime",
  "venue",
  "city",
  "address",
  "ticketTypes",
  "lineup",
  "details",
  "ageLimit",
  "refundPolicy",
  "terms",
];

const shape = (doc) => {
  const stored = doc?.marketplace || {};
  const rate = Number(stored.commissionRate);
  return {
    commissionRate: Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 100) : 0,
    autoSettle: {
      enabled: Boolean(stored.autoSettle?.enabled),
      frequency: stored.autoSettle?.frequency === "monthly" ? "monthly" : "weekly",
      graceDays: Math.min(Math.max(Number.parseInt(stored.autoSettle?.graceDays, 10) || 0, 0), 30),
    },
    reapprovalFields: Array.isArray(stored.reapprovalFields)
      ? stored.reapprovalFields.filter((field) => REVIEWABLE_FIELDS.includes(field))
      : DEFAULT_REAPPROVAL_FIELDS,
  };
};

export const getMarketplaceSettings = async () =>
  shape(await PlatformSetting.findOne({ key: PLATFORM_KEY }).select("marketplace").lean());

export const saveMarketplaceSettings = async (body, adminId) => {
  const current = await getMarketplaceSettings();
  const next = { ...current };

  if (body?.commissionRate !== undefined) {
    const rate = Number(body.commissionRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw Object.assign(new Error("Commission must be between 0 and 100 percent"), { statusCode: 400 });
    }
    next.commissionRate = Math.round(rate * 100) / 100;
  }
  if (body?.autoSettle && typeof body.autoSettle === "object") {
    const a = body.autoSettle;
    const grace = Number.parseInt(a.graceDays, 10);
    if (a.graceDays !== undefined && (!Number.isFinite(grace) || grace < 0 || grace > 30)) {
      throw Object.assign(new Error("Waiting days must be between 0 and 30"), { statusCode: 400 });
    }
    next.autoSettle = {
      enabled: a.enabled === undefined ? current.autoSettle.enabled : Boolean(a.enabled),
      frequency: a.frequency === "monthly" ? "monthly" : a.frequency === "weekly" ? "weekly" : current.autoSettle.frequency,
      graceDays: a.graceDays === undefined ? current.autoSettle.graceDays : grace,
    };
  }
  if (Array.isArray(body?.reapprovalFields)) {
    next.reapprovalFields = REVIEWABLE_FIELDS.filter((field) => body.reapprovalFields.includes(field));
  }

  await PlatformSetting.findOneAndUpdate(
    { key: PLATFORM_KEY },
    { $set: { marketplace: next, updatedBy: adminId || null }, $setOnInsert: { key: PLATFORM_KEY } },
    { upsert: true }
  );
  return { before: current, after: next };
};

/** The rate that applies to one organization right now. */
export const commissionRateFor = async (organization) => {
  if (organization?.commissionRate !== null && organization?.commissionRate !== undefined) {
    return Number(organization.commissionRate);
  }
  return (await getMarketplaceSettings()).commissionRate;
};
