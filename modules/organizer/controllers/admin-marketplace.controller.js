import User from "../../user/model/User.js";
import Event from "../../event/models/Event.js";
import Booking from "../../movies/models/Booking.js";
import { getSales } from "../../event/services/event.service.js";
import { saveEventChanges, text } from "../../event/controllers/admin-event.controller.js";
import Organization from "../models/Organization.js";
import OrganizationMember from "../models/OrganizationMember.js";
import OrganizerPayout, { PAYOUT_STATUSES } from "../models/OrganizerPayout.js";
import AuditLog from "../models/AuditLog.js";
import { REVIEWABLE_FIELDS, commissionRateFor, getMarketplaceSettings, saveMarketplaceSettings } from "../services/settings.js";
import { fail } from "../services/access.js";
import { audit } from "../services/audit.js";
import { moveListing } from "../services/lifecycle.js";
import { notifyOrganization } from "../services/notify.js";
import { refundListingBookings } from "../services/cancellation.js";
import { createSettlement, runAutoSettlement } from "../services/settlement.js";
import { renderInvoice } from "../services/invoice.js";
import { computePayout, earningsFor, money, orgListingIds, refundAdjustments, salesSummary, trend } from "../services/finance.js";
import { escapeRegex, handle, idOf, listingView, orgView, pageOf } from "./organizer.controller.js";

const adminActor = (req) => ({ id: req.user._id, name: req.user.name || "Admin", role: "admin" });

// ---------- overview ----------

export const overview = handle(async (req, res) => {
  const days = Math.min(Math.max(Number.parseInt(req.query.days, 10) || 30, 1), 365);
  const from = new Date(Date.now() - days * 86400000);
  const ids = await Event.find({ lifecycle: { $exists: true } }).distinct("_id");
  const listingIds = ids.map(String);

  const [lifecycles, orgs, pendingEdits, all, recent, series, payoutRows, upcoming, refundsOpen] = await Promise.all([
    Event.aggregate([{ $match: { lifecycle: { $exists: true } } }, { $group: { _id: "$lifecycle", n: { $sum: 1 } } }]),
    Organization.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    Event.countDocuments({ lifecycle: { $exists: true }, $or: [{ pendingChanges: { $exists: true, $ne: null } }, { cancellationRequest: { $exists: true, $ne: null } }] }),
    salesSummary(listingIds),
    salesSummary(listingIds, { from }),
    trend(listingIds, days),
    OrganizerPayout.aggregate([{ $group: { _id: "$status", n: { $sum: 1 }, total: { $sum: "$netPayable" }, commission: { $sum: "$commission" } } }]),
    Event.countDocuments({ lifecycle: { $in: ["published", "scheduled"] }, startDateTime: { $gt: new Date() }, organizationId: { $ne: null } }),
    Booking.countDocuments({ showType: "event", itemId: { $in: listingIds }, status: "cancelled", updatedAt: { $gte: from } }).catch(() => 0),
  ]);

  const life = (...s) => lifecycles.filter((l) => s.includes(l._id)).reduce((t, l) => t + l.n, 0);
  const org = (s) => orgs.find((o) => o._id === s)?.n || 0;
  const payout = (s) => payoutRows.find((p) => p._id === s) || { n: 0, total: 0, commission: 0 };
  const rate = (await getMarketplaceSettings()).commissionRate;
  const recentLogs = await AuditLog.find().sort({ createdAt: -1 }).limit(8).select("-before -after").lean();

  res.json({
    days,
    sales: {
      grossSales: all.grossSales,
      periodGross: recent.grossSales,
      bookings: all.bookings,
      tickets: all.tickets,
      // Commission actually settled in payouts; the platform default rate is shown for estimates.
      commissionSettled: money(payoutRows.filter((p) => p._id !== "cancelled").reduce((t, p) => t + p.commission, 0)),
      defaultCommissionRate: rate,
    },
    listings: {
      active: life("published", "scheduled"),
      pending: life("submitted", "under_review"),
      rejected: life("rejected", "changes_requested"),
      pendingEdits,
      upcoming,
    },
    organizers: { pending: org("pending"), active: org("active"), suspended: org("suspended") },
    payouts: { pending: payout("pending"), processing: payout("processing"), failed: payout("failed"), pendingAmount: money(payout("pending").total) },
    refundsRecent: refundsOpen,
    trend: series,
    recentActivity: recentLogs,
  });
});

/** Small, cheap counts for the sidebar badges: things waiting on an admin. */
export const counts = handle(async (req, res) => {
  const [approvals, organizers, payouts] = await Promise.all([
    Event.countDocuments({
      lifecycle: { $exists: true },
      $or: [
        { lifecycle: { $in: ["submitted", "under_review"] } },
        { pendingChanges: { $exists: true, $ne: null } },
        { cancellationRequest: { $exists: true, $ne: null } },
      ],
    }),
    Organization.countDocuments({ status: "pending" }),
    OrganizerPayout.countDocuments({ status: "pending" }),
  ]);
  res.json({ approvals, organizers, payouts });
});

// ---------- listing approvals ----------

const PENDING_FILTER = {
  $or: [
    { lifecycle: { $in: ["submitted", "under_review"] } },
    { pendingChanges: { $exists: true, $ne: null } },
    { cancellationRequest: { $exists: true, $ne: null } },
  ],
};

export const listListings = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req);
  const filter = { lifecycle: { $exists: true } };
  const queue = String(req.query.queue || "");
  const and = [];

  if (queue === "pending") and.push(PENDING_FILTER);
  else if (queue === "resubmitted") and.push({ lifecycle: { $in: ["submitted", "under_review"] }, "reviewHistory.action": { $in: ["request_changes", "reject"] } });
  else if (queue === "edits") and.push({ pendingChanges: { $exists: true, $ne: null } });
  else if (req.query.lifecycle) filter.lifecycle = String(req.query.lifecycle);

  if (idOf(req.query.organizationId)) filter.organizationId = String(req.query.organizationId);
  if (req.query.type) filter.listingType = String(req.query.type);
  if (req.query.from || req.query.to) {
    filter["review.submittedAt"] = {
      ...(req.query.from && { $gte: new Date(String(req.query.from)) }),
      ...(req.query.to && { $lte: new Date(String(req.query.to)) }),
    };
  }
  if (req.query.q) filter.title = new RegExp(escapeRegex(String(req.query.q).slice(0, 60)), "i");
  if (and.length) filter.$and = and;

  const [rows, total] = await Promise.all([
    Event.find(filter).sort({ "review.submittedAt": 1, updatedAt: -1 }).skip(skip).limit(limit).lean(),
    Event.countDocuments(filter),
  ]);
  const orgs = new Map(
    (await Organization.find({ _id: { $in: rows.map((r) => r.organizationId) } }).select("name status kyc.status").lean()).map((o) => [String(o._id), o])
  );
  res.json({
    listings: rows.map((r) => ({
      id: String(r._id),
      title: r.title,
      listingType: r.listingType,
      lifecycle: r.lifecycle,
      startDateTime: r.startDateTime,
      submittedAt: r.review?.submittedAt,
      hasPendingChanges: Boolean(r.pendingChanges),
      cancellationRequested: Boolean(r.cancellationRequest),
      organization: orgs.get(String(r.organizationId)) ? { id: String(r.organizationId), name: orgs.get(String(r.organizationId)).name, status: orgs.get(String(r.organizationId)).status, kyc: orgs.get(String(r.organizationId)).kyc?.status } : null,
    })),
    total,
    page: number,
    pages: Math.ceil(total / limit),
  });
});

export const getListing = handle(async (req, res) => {
  const event = idOf(req.params.id) ? await Event.findOne({ _id: req.params.id, lifecycle: { $exists: true } }) : null;
  if (!event) throw fail("Listing not found", 404);
  const org = await Organization.findById(event.organizationId);
  res.json({
    listing: listingView(event.toObject(), await getSales([event._id])),
    organization: org ? orgView(org, { full: true }) : null,
    reapprovalFields: (await getMarketplaceSettings()).reapprovalFields,
  });
});

const NEEDS_COMMENT = ["reject", "request_changes", "reject_changes", "cancel", "disable"];

/** POST /admin/marketplace/listings/:id/review { action, comment } */
export const reviewListing = handle(async (req, res) => {
  const event = idOf(req.params.id) ? await Event.findOne({ _id: req.params.id, lifecycle: { $exists: true } }) : null;
  if (!event) throw fail("Listing not found", 404);

  const action = String(req.body.action || "");
  const comment = text(req.body.comment, "Comment", { max: 2000 });
  if (NEEDS_COMMENT.includes(action) && !comment) throw fail("A reason is required for this decision");
  const actor = adminActor(req);
  const from = event.lifecycle;
  const reviewed = { "review.reviewedBy": req.user._id, "review.reviewedAt": new Date(), "review.comment": comment };
  let updated;

  if (action === "start_review") {
    updated = await moveListing(event, "start_review", actor, { comment });
  } else if (action === "approve") {
    const org = await Organization.findById(event.organizationId).select("status");
    if (!org || org.status !== "active") throw fail("The organizer's account is not active", 409);
    updated = await moveListing(event, "approve", actor, { comment, set: reviewed });
  } else if (action === "reject") {
    updated = await moveListing(event, "reject", actor, { comment, set: reviewed });
  } else if (action === "request_changes") {
    updated = await moveListing(event, "request_changes", actor, { comment, set: reviewed });
  } else if (action === "disable") {
    updated = await moveListing(event, "disable", actor, { comment, set: { disabledBy: "admin", ...reviewed } });
  } else if (action === "enable") {
    updated = await moveListing(event, "enable", actor, { comment, set: { disabledBy: null } });
  } else if (action === "cancel") {
    updated = await moveListing(event, "cancel", actor, { comment, set: reviewed, unset: { cancellationRequest: "" } });
  } else if (action === "archive") {
    updated = await moveListing(event, "archive", actor, { comment });
  } else if (action === "approve_changes" || action === "reject_changes") {
    if (!event.pendingChanges) throw fail("There are no pending changes on this listing", 409);
    const pending = event.pendingChanges;
    event.pendingChanges = undefined;
    event.reviewHistory.push({ action, from: event.lifecycle, to: event.lifecycle, by: req.user._id, byName: actor.name, role: "admin", comment, at: new Date() });
    event.review.reviewedBy = req.user._id;
    event.review.reviewedAt = new Date();
    event.review.comment = comment;
    // Applying goes through the same checks as an admin edit: sold tiers cannot shrink or vanish.
    if (action === "approve_changes") await saveEventChanges(event, pending);
    else await event.save({ validateBeforeSave: false });
    updated = event;
  } else if (action === "dismiss_cancellation") {
    event.cancellationRequest = undefined;
    await event.save({ validateBeforeSave: false });
    updated = event;
  } else {
    throw fail("Unknown review action");
  }

  await audit({
    actor,
    organizationId: event.organizationId,
    resourceType: "listing",
    resourceId: event._id,
    resourceLabel: event.title,
    action: `listing.${action}`,
    before: { lifecycle: from },
    after: { lifecycle: updated.lifecycle },
    meta: comment ? { comment } : null,
  });

  const MESSAGES = {
    approve: updated.lifecycle === "scheduled" ? "was approved and is scheduled to go live" : "was approved and is now live",
    reject: "was rejected",
    request_changes: "needs changes",
    disable: "was disabled by EpicShow",
    enable: "was re-enabled",
    cancel: "was cancelled by EpicShow",
    approve_changes: "had its changes approved",
    reject_changes: "had its changes declined",
  };
  if (MESSAGES[action]) {
    await notifyOrganization(event.organizationId, {
      title: `Listing ${action === "approve" ? "approved" : action.replace(/_/g, " ")}`,
      message: `"${event.title}" ${MESSAGES[action]}.${comment ? ` Note: ${comment}` : ""}`,
      key: `review:${event._id}:${action}:${Date.now()}`,
    });
  }

  let refunds = null;
  if (action === "cancel") {
    refunds = await refundListingBookings(updated, { reason: comment });
    await audit({ actor, organizationId: event.organizationId, resourceType: "listing", resourceId: event._id, resourceLabel: event.title, action: "listing.refunds_issued", after: refunds });
    await notifyOrganization(event.organizationId, { title: "Refunds issued", message: `${refunds.refunded} booking(s) of "${event.title}" were refunded to buyers (₹${refunds.amount}).${refunds.failed ? ` ${refunds.failed} could not be refunded and will be retried.` : ""}`, key: `refunds:${event._id}:${Date.now()}` });
  }

  res.json({ listing: listingView(updated.toObject(), await getSales([updated._id])), refunds });
});

/** POST /admin/marketplace/listings/:id/refund-all: retries refunds for a cancelled listing. */
export const retryListingRefunds = handle(async (req, res) => {
  const event = idOf(req.params.id) ? await Event.findOne({ _id: req.params.id, lifecycle: "cancelled" }) : null;
  if (!event) throw fail("Only cancelled listings can be refunded", 404);
  const refunds = await refundListingBookings(event, { reason: "The event was cancelled" });
  await audit({ actor: adminActor(req), organizationId: event.organizationId, resourceType: "listing", resourceId: event._id, resourceLabel: event.title, action: "listing.refunds_retried", after: refunds });
  res.json({ refunds });
});

// ---------- organizers ----------

export const listOrganizers = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req);
  const filter = {};
  if (["pending", "active", "suspended", "deactivated"].includes(req.query.status)) filter.status = req.query.status;
  if (["unsubmitted", "pending", "verified", "rejected"].includes(req.query.kyc)) filter["kyc.status"] = req.query.kyc;
  if (req.query.q) filter.name = new RegExp(escapeRegex(String(req.query.q).slice(0, 60)), "i");

  const [rows, total] = await Promise.all([
    Organization.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate("ownerId", "name email").lean(),
    Organization.countDocuments(filter),
  ]);
  const counts = await Event.aggregate([
    { $match: { organizationId: { $in: rows.map((r) => r._id) } } },
    { $group: { _id: "$organizationId", listings: { $sum: 1 }, live: { $sum: { $cond: [{ $in: ["$lifecycle", ["published", "scheduled"]] }, 1, 0] } } } },
  ]);
  const byOrg = new Map(counts.map((c) => [String(c._id), c]));
  res.json({
    organizers: rows.map((o) => ({
      ...orgView(o),
      owner: o.ownerId ? { id: String(o.ownerId._id), name: o.ownerId.name, email: o.ownerId.email } : null,
      commissionRate: o.commissionRate,
      listings: byOrg.get(String(o._id))?.listings || 0,
      liveListings: byOrg.get(String(o._id))?.live || 0,
    })),
    total,
    page: number,
    pages: Math.ceil(total / limit),
  });
});

export const getOrganizer = handle(async (req, res) => {
  const org = idOf(req.params.id) ? await Organization.findById(req.params.id).populate("ownerId", "name email phone") : null;
  if (!org) throw fail("Organizer not found", 404);
  const rate = await commissionRateFor(org);
  const [team, listings, history] = await Promise.all([
    OrganizationMember.countDocuments({ organizationId: org._id }),
    Event.find({ organizationId: org._id, lifecycle: { $exists: true } }).select("title lifecycle listingType startDateTime").sort({ updatedAt: -1 }).limit(25).lean(),
    AuditLog.find({ organizationId: org._id }).sort({ createdAt: -1 }).limit(30).select("-before -after").lean(),
  ]);
  const earnings = await earningsFor(org, rate);
  res.json({
    organizer: {
      ...orgView(org, { full: true }),
      owner: org.ownerId ? { id: String(org.ownerId._id), name: org.ownerId.name, email: org.ownerId.email, phone: org.ownerId.phone } : null,
      commissionRate: org.commissionRate,
      commissionHistory: org.commissionHistory,
      effectiveRate: rate,
      team,
    },
    listings,
    earnings,
    history,
  });
});

const sweepLiveListings = async (organizationId, actor, reason) => {
  const live = await Event.find({ organizationId, lifecycle: { $in: ["published", "scheduled"] } });
  for (const event of live) {
    try {
      await moveListing(event, "disable", actor, { comment: reason, set: { disabledBy: "admin" } });
    } catch (error) {
      console.error("Could not disable listing during suspension:", event._id, error.message);
    }
  }
  return live.length;
};

/** POST /admin/marketplace/organizers/:id/verify { decision: "verify" | "reject", note } */
export const verifyOrganizer = handle(async (req, res) => {
  const org = idOf(req.params.id) ? await Organization.findById(req.params.id) : null;
  if (!org) throw fail("Organizer not found", 404);
  const decision = String(req.body.decision || "");
  const note = text(req.body.note, "Note", { max: 1000 });
  if (!["verify", "reject"].includes(decision)) throw fail("Decision must be verify or reject");
  if (decision === "reject" && !note) throw fail("Tell the organizer what to fix");
  if (org.kyc.status === "unsubmitted") throw fail("The organizer has not submitted verification details", 409);

  const before = { kyc: org.kyc.status, status: org.status };
  org.kyc.status = decision === "verify" ? "verified" : "rejected";
  org.kyc.note = note;
  org.kyc.reviewedBy = req.user._id;
  org.kyc.reviewedAt = new Date();
  if (decision === "verify" && org.status === "pending") org.status = "active";
  await org.save();

  if (decision === "verify") {
    // Opens the organizer workspace link for the owner; never touches an admin account.
    await User.updateOne({ _id: org.ownerId, role: "user" }, { $set: { role: "organizer" } });
  }

  await audit({ actor: adminActor(req), organizationId: org._id, resourceType: "organization", resourceId: org._id, resourceLabel: org.name, action: `organizer.kyc_${decision === "verify" ? "verified" : "rejected"}`, before, after: { kyc: org.kyc.status, status: org.status }, meta: note ? { note } : null });
  await notifyOrganization(org._id, {
    title: decision === "verify" ? "You are verified" : "Verification needs attention",
    message: decision === "verify" ? "Your organization is verified. You can now submit listings." : `Verification was not approved. ${note}`,
    key: `kyc:${org._id}:${decision}:${Date.now()}`,
  }, ["owner"]);
  res.json({ organizer: orgView(org, { full: true }) });
});

/** POST /admin/marketplace/organizers/:id/status { status, reason } */
export const setOrganizerStatus = handle(async (req, res) => {
  const org = idOf(req.params.id) ? await Organization.findById(req.params.id) : null;
  if (!org) throw fail("Organizer not found", 404);
  const status = String(req.body.status || "");
  const reason = text(req.body.reason, "Reason", { max: 1000 });
  if (!["active", "suspended", "deactivated"].includes(status)) throw fail("Status must be active, suspended or deactivated");
  if (status !== "active" && !reason) throw fail("A reason is required");
  if (status === "active" && org.kyc.status !== "verified") throw fail("Verify the organizer before activating the account", 409);
  if (org.status === status) throw fail(`The organizer is already ${status}`, 409);

  const before = { status: org.status };
  org.status = status;
  org.statusReason = status === "active" ? "" : reason;
  await org.save();

  // A suspension overrides organizer controls: live listings stop taking bookings.
  const disabled = status === "active" ? 0 : await sweepLiveListings(org._id, adminActor(req), `Organization ${status}: ${reason}`);

  await audit({ actor: adminActor(req), organizationId: org._id, resourceType: "organization", resourceId: org._id, resourceLabel: org.name, action: `organizer.${status}`, before, after: { status }, meta: { reason, listingsDisabled: disabled } });
  await notifyOrganization(org._id, {
    title: `Organization ${status}`,
    message: status === "active" ? "Your organization is active again." : `Your organization was ${status}. ${reason}`,
    key: `orgstatus:${org._id}:${Date.now()}`,
  }, ["owner"]);
  res.json({ organizer: orgView(org, { full: true }), listingsDisabled: disabled });
});

/** PATCH /admin/marketplace/organizers/:id/settings { commissionRate, limits } */
export const updateOrganizerSettings = handle(async (req, res) => {
  const org = idOf(req.params.id) ? await Organization.findById(req.params.id) : null;
  if (!org) throw fail("Organizer not found", 404);
  const before = { commissionRate: org.commissionRate, limits: org.limits?.toObject?.() };

  if (req.body.commissionRate !== undefined) {
    const rate = req.body.commissionRate === null ? null : Number(req.body.commissionRate);
    if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 100)) throw fail("Commission must be between 0 and 100 percent");
    if (rate !== org.commissionRate) {
      org.commissionRate = rate;
      org.commissionHistory.push({ rate, effectiveFrom: new Date(), setBy: req.user._id });
    }
  }
  if (req.body.limits) {
    if (req.body.limits.maxActiveListings !== undefined) {
      const max = Number(req.body.limits.maxActiveListings);
      if (!Number.isInteger(max) || max < 0 || max > 10000) throw fail("Active listing limit must be a whole number (0 means no limit)");
      org.limits.maxActiveListings = max;
    }
    if (typeof req.body.limits.canCreateListings === "boolean") org.limits.canCreateListings = req.body.limits.canCreateListings;
  }
  await org.save();
  await audit({ actor: adminActor(req), organizationId: org._id, resourceType: "organization", resourceId: org._id, resourceLabel: org.name, action: "organizer.settings_changed", before, after: { commissionRate: org.commissionRate, limits: org.limits.toObject() } });
  res.json({ organizer: orgView(org, { full: true }), commissionRate: org.commissionRate });
});

// ---------- marketplace settings ----------

export const getSettings = handle(async (req, res) => {
  res.json({ settings: await getMarketplaceSettings(), reviewableFields: REVIEWABLE_FIELDS });
});

export const updateSettings = handle(async (req, res) => {
  const { before, after } = await saveMarketplaceSettings(req.body, req.user._id);
  await audit({ actor: adminActor(req), resourceType: "settings", resourceId: "marketplace", resourceLabel: "Marketplace rules", action: "settings.marketplace_changed", before, after });
  res.json({ settings: after });
});

// ---------- payouts ----------

export const listPayouts = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req);
  const filter = {};
  if (PAYOUT_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (idOf(req.query.organizationId)) filter.organizationId = String(req.query.organizationId);

  const [rows, total, totals] = await Promise.all([
    OrganizerPayout.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate("organizationId", "name").lean(),
    OrganizerPayout.countDocuments(filter),
    OrganizerPayout.aggregate([{ $group: { _id: "$status", n: { $sum: 1 }, net: { $sum: "$netPayable" } } }]),
  ]);
  res.json({
    payouts: rows.map((p) => ({ ...p, organization: p.organizationId ? { id: String(p.organizationId._id), name: p.organizationId.name } : null, organizationId: String(p.organizationId?._id || p.organizationId) })),
    totals: Object.fromEntries(totals.map((t) => [t._id, { count: t.n, net: money(t.net) }])),
    total,
    page: number,
    pages: Math.ceil(total / limit),
  });
});

/** POST /admin/marketplace/payouts/generate: reconcile a period for one organizer. */
export const generatePayout = handle(async (req, res) => {
  const org = idOf(req.body.organizationId) ? await Organization.findById(req.body.organizationId) : null;
  if (!org) throw fail("Organizer not found", 404);
  const payout = await createSettlement({
    org,
    from: new Date(req.body.periodStart),
    to: new Date(req.body.periodEnd),
    deductions: Number(req.body.deductions || 0),
    deductionNote: text(req.body.deductionNote, "Deduction note", { max: 300 }),
    actor: adminActor(req),
  });
  res.status(201).json({ payout });
});

/** GET /admin/marketplace/payouts/:id/invoice */
export const payoutInvoice = handle(async (req, res) => {
  const payout = idOf(req.params.id) ? await OrganizerPayout.findById(req.params.id) : null;
  if (!payout) throw fail("Settlement not found", 404);
  res.type("html").send(await renderInvoice(payout));
});

/** POST /admin/marketplace/payouts/run-auto: run the scheduled settlement now. */
export const runAutoNow = handle(async (req, res) => {
  res.json(await runAutoSettlement());
});

const NEXT = { pending: ["processing", "cancelled"], processing: ["paid", "failed"], failed: ["processing", "cancelled"], paid: [], cancelled: [] };

/** POST /admin/marketplace/payouts/:id/status { status, reference, note }: only admins can move money state. */
export const setPayoutStatus = handle(async (req, res) => {
  const payout = idOf(req.params.id) ? await OrganizerPayout.findById(req.params.id) : null;
  if (!payout) throw fail("Settlement not found", 404);
  const status = String(req.body.status || "");
  const reference = text(req.body.reference, "Transaction reference", { max: 120 });
  const note = text(req.body.note, "Note", { max: 500 });
  if (!NEXT[payout.status]?.includes(status)) throw fail(`A ${payout.status} settlement cannot become ${status}`, 409);
  if (status === "paid" && !reference) throw fail("Enter the bank or gateway transaction reference");
  if ((status === "failed" || status === "cancelled") && !note) throw fail("Add a note explaining why");

  const before = { status: payout.status, reference: payout.reference };
  // Compare-and-set so two admins cannot both complete the same settlement.
  const updated = await OrganizerPayout.findOneAndUpdate(
    { _id: payout._id, status: payout.status },
    {
      $set: { status, ...(reference && { reference }), ...(note && { note }) },
      $push: { history: { status, at: new Date(), by: req.user._id, note, reference } },
    },
    { new: true }
  );
  if (!updated) throw fail("This settlement was just updated by someone else", 409);

  await audit({ actor: adminActor(req), organizationId: payout.organizationId, resourceType: "payout", resourceId: payout._id, action: `payout.${status}`, before, after: { status, reference }, meta: note ? { note } : null });
  await notifyOrganization(payout.organizationId, { title: `Settlement ${status}`, message: `A settlement of ₹${payout.netPayable} is now ${status}.${status === "paid" ? ` Reference: ${reference}` : ""}`, key: `payout:${payout._id}:${status}` }, ["owner", "finance_manager"]);
  res.json({ payout: updated });
});

// ---------- audit ----------

export const listAuditLogs = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req, 100);
  const filter = {};
  if (req.query.resourceType) filter.resourceType = String(req.query.resourceType);
  if (req.query.action) filter.action = new RegExp(`^${escapeRegex(String(req.query.action).slice(0, 40))}`);
  if (idOf(req.query.organizationId)) filter.organizationId = String(req.query.organizationId);
  if (idOf(req.query.actorId)) filter.actorId = String(req.query.actorId);
  if (req.query.from || req.query.to) {
    filter.createdAt = { ...(req.query.from && { $gte: new Date(String(req.query.from)) }), ...(req.query.to && { $lte: new Date(String(req.query.to)) }) };
  }
  if (req.query.q) filter.resourceLabel = new RegExp(escapeRegex(String(req.query.q).slice(0, 60)), "i");

  const [logs, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).populate("organizationId", "name").lean(),
    AuditLog.countDocuments(filter),
  ]);
  res.json({ logs, total, page: number, pages: Math.ceil(total / limit) });
});
