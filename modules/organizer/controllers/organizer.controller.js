import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Movie from "../../movies/models/Movie.js";
import User from "../../user/model/User.js";
import Event from "../../event/models/Event.js";
import { getSales, tierKey, toEventView } from "../../event/services/event.service.js";
import { saveEventChanges, slugFor, text } from "../../event/controllers/admin-event.controller.js";
import { readTicketToken } from "../../tickets/service/ticket-token.service.js";
import { findTicket } from "../../tickets/service/ticket-status.service.js";
import { createTicketToken } from "../../tickets/service/ticket-token.service.js";
import Payment from "../../movies/models/Payment.js";
import crypto from "node:crypto";
import Organization from "../models/Organization.js";
import OrganizationMember, { ORG_ROLES } from "../models/OrganizationMember.js";
import CheckIn from "../models/CheckIn.js";
import TicketPass from "../../tickets/models/TicketPass.js";
import { activePasses, categoriesOf, findPass, seatTiers, unsharedSeats } from "../../tickets/service/pass.service.js";
import AuditLog from "../models/AuditLog.js";
import { actorOf, fail, isAssignedOnly, listingScope, loadMemberships, permissionsOf } from "../services/access.js";
import { audit } from "../services/audit.js";
import { getMarketplaceSettings, commissionRateFor } from "../services/settings.js";
import { moveListing } from "../services/lifecycle.js";
import { changedFields, parseListing } from "../services/listing.js";
import { notifyAdmins, notifyOne } from "../services/notify.js";
import OrganizerPayout from "../models/OrganizerPayout.js";
import { renderInvoice } from "../services/invoice.js";
import { refundBooking, wasCheckedIn } from "../services/cancellation.js";
import { earningsFor, money, salesSummary, trend } from "../services/finance.js";

export const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (!error.statusCode) console.error(error);
    res.status(error.statusCode || 500).json({
      message: error.statusCode ? error.message : "Something went wrong",
      ...(error.code && { code: error.code }),
    });
  }
};

export const idOf = (value) => (mongoose.isValidObjectId(value) ? String(value) : null);
export const pageOf = (req, max = 50) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), max);
  const number = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  return { limit, number, skip: (number - 1) * limit };
};
export const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const orgView = (org, { full = false } = {}) => ({
  id: String(org._id),
  name: org.name,
  logo: org.logo,
  description: org.description,
  contactEmail: org.contactEmail,
  contactPhone: org.contactPhone,
  website: org.website,
  address: org.address,
  status: org.status,
  statusReason: org.statusReason,
  kyc: {
    ...org.kyc,
    // The organizer sees only the tail of their own tax id; admins review the whole thing.
    taxId: full ? org.kyc?.taxId : org.kyc?.taxId ? `••••${String(org.kyc.taxId).slice(-4)}` : "",
  },
  limits: org.limits,
  createdAt: org.createdAt,
});

const profileFields = (body = {}) => ({
  name: text(body.name, "Organization name", { required: true, max: 120 }),
  logo: text(body.logo, "Logo", { max: 500 }),
  description: text(body.description, "Description", { max: 2000 }),
  contactEmail: text(body.contactEmail, "Contact email", { max: 120 }).toLowerCase(),
  contactPhone: text(body.contactPhone, "Contact phone", { max: 30 }),
  website: text(body.website, "Website", { max: 200 }),
  address: {
    line: text(body.address?.line, "Address", { max: 200 }),
    city: text(body.address?.city, "City", { max: 60 }),
    state: text(body.address?.state, "State", { max: 60 }),
    pincode: text(body.address?.pincode, "Pincode", { max: 12 }),
  },
});

const kycFields = (body = {}) => ({
  legalName: text(body.legalName, "Legal name", { required: true, max: 160 }),
  businessType: text(body.businessType, "Business type", { required: true, max: 60 }),
  taxId: text(body.taxId, "Tax ID", { required: true, max: 30 }),
  documents: (Array.isArray(body.documents) ? body.documents : []).slice(0, 8).map((d) => {
    const url = text(d?.url, "Document link", { required: true, max: 500 });
    if (!/^https:\/\//.test(url)) throw fail("Document links must start with https://");
    return { label: text(d?.label, "Document name", { max: 80 }), url };
  }),
});

// ---------- onboarding ----------

/** POST /organizer/apply: any signed-in user may apply; an admin decides. */
export const apply = handle(async (req, res) => {
  if (req.user.role === "admin") throw fail("Admin accounts cannot become organizers", 403);
  if ((await loadMemberships(req.user._id)).length) throw fail("You already have an organizer account", 409);

  const profile = profileFields(req.body);
  const kyc = kycFields(req.body.kyc);
  const org = await Organization.create({
    ...profile,
    ownerId: req.user._id,
    status: "pending",
    kyc: { ...kyc, status: "pending", submittedAt: new Date() },
  });
  await OrganizationMember.create({ organizationId: org._id, userId: req.user._id, role: "owner" });

  await audit({
    actor: { id: req.user._id, name: req.user.name, role: "applicant" },
    organizationId: org._id,
    resourceType: "organization",
    resourceId: org._id,
    resourceLabel: org.name,
    action: "organizer.applied",
  });
  await notifyAdmins({ title: "New organizer application", message: `${org.name} applied to become an organizer.`, key: `apply:${org._id}` });
  res.status(201).json({ organization: orgView(org) });
});

/** GET /organizer/me: what the signed-in user can open in the organizer workspace. */
export const me = handle(async (req, res) => {
  const memberships = await loadMemberships(req.user._id);
  res.json({
    organizations: memberships.map((m) => ({
      organization: orgView(m.organizationId),
      role: m.role,
      permissions: permissionsOf(m.role),
      listingIds: isAssignedOnly(m.role) ? (m.listingIds || []).map(String) : null,
    })),
  });
});

export const getOrganization = handle(async (req, res) => {
  res.json({ organization: orgView(req.org), role: req.member.role, permissions: permissionsOf(req.member.role) });
});

export const updateOrganization = handle(async (req, res) => {
  const org = await Organization.findById(req.org._id);
  const before = orgView(org);
  org.set(profileFields(req.body));
  // KYC can be (re)submitted until verified; verification itself is admin-only.
  if (req.body.kyc && org.kyc.status !== "verified") {
    org.set("kyc", { ...org.kyc.toObject(), ...kycFields(req.body.kyc), status: "pending", submittedAt: new Date() });
    await notifyAdmins({ title: "Organizer verification submitted", message: `${org.name} sent KYC details for review.`, key: `kyc:${org._id}:${Date.now()}` });
  }
  await org.save();
  await audit({
    actor: actorOf(req),
    organizationId: org._id,
    resourceType: "organization",
    resourceId: org._id,
    resourceLabel: org.name,
    action: "organization.updated",
    before,
    after: orgView(org),
  });
  res.json({ organization: orgView(org) });
});

// ---------- listings ----------

export const listingView = (event, sales) => ({
  ...toEventView(event, sales),
  // toEventView hides review internals from the public; the owner and admins get them back.
  review: event.review,
  reviewHistory: event.reviewHistory || [],
  hasPendingChanges: Boolean(event.pendingChanges),
  pendingChanges: event.pendingChanges || null,
  cancellationRequest: event.cancellationRequest || null,
  disabledBy: event.disabledBy,
  lifecycle: event.lifecycle,
  listingType: event.listingType,
  details: event.details,
  organizationId: event.organizationId,
});

const findOwn = async (req, id) => {
  const listingId = idOf(id);
  const event = listingId ? await Event.findOne({ $and: [listingScope(req), { _id: listingId }] }) : null;
  if (!event) throw fail("Listing not found", 404);
  return event;
};

export const listListings = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req);
  const filter = listingScope(req);
  if (req.query.lifecycle) filter.lifecycle = String(req.query.lifecycle);
  if (req.query.type) filter.listingType = String(req.query.type);
  if (req.query.q) filter.title = new RegExp(escapeRegex(String(req.query.q).slice(0, 60)), "i");

  const [rows, total] = await Promise.all([
    Event.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    Event.countDocuments(filter),
  ]);
  const sales = await getSales(rows.map((r) => r._id));
  res.json({ listings: rows.map((r) => listingView(r, sales)), total, page: number, pages: Math.ceil(total / limit) });
});

export const getListing = handle(async (req, res) => {
  const event = await findOwn(req, req.params.id);
  res.json({ listing: listingView(event.toObject(), await getSales([event._id])) });
});

const assertCanCreate = (org) => {
  if (org.limits?.canCreateListings === false) throw fail("Creating listings is turned off for your organization", 403);
};

const assertActiveLimit = async (org, excludeId) => {
  const max = org.limits?.maxActiveListings || 0;
  if (!max) return;
  const live = await Event.countDocuments({
    organizationId: org._id,
    lifecycle: { $in: ["submitted", "under_review", "approved", "scheduled", "published"] },
    ...(excludeId && { _id: { $ne: excludeId } }),
  });
  if (live >= max) throw fail(`Your organization can have ${max} active listings at a time`, 409);
};

export const createListing = handle(async (req, res) => {
  assertCanCreate(req.org);
  const data = await parseListing(req.body, { strict: false });
  const event = new Event({
    ...data,
    organizationId: req.org._id,
    organizerId: req.user._id,
    organizerName: data.organizerName || req.org.name,
    slug: slugFor(data.title),
    lifecycle: "draft",
    status: "draft",
    reviewHistory: [{ action: "create", from: "", to: "draft", by: req.user._id, byName: req.user.name, role: actorOf(req).role, comment: "", at: new Date() }],
  });
  // A draft may be incomplete; the full check runs when it is submitted.
  await event.save({ validateBeforeSave: false });
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "listing", resourceId: event._id, resourceLabel: event.title, action: "listing.created" });
  res.status(201).json({ listing: listingView(event.toObject(), new Map()) });
});

const EDITABLE_IN_PLACE = ["draft", "changes_requested", "rejected"];
const LIVE = ["published", "scheduled", "disabled"];

export const updateListing = handle(async (req, res) => {
  const event = await findOwn(req, req.params.id);
  const before = { title: event.title, lifecycle: event.lifecycle };
  const scope = { actor: actorOf(req), organizationId: req.org._id, resourceType: "listing", resourceId: event._id };

  if (EDITABLE_IN_PLACE.includes(event.lifecycle)) {
    const data = await parseListing({ ...req.body, listingType: event.listingType }, { strict: false });
    event.set(data);
    await event.save({ validateBeforeSave: false });
    await audit({ ...scope, resourceLabel: event.title, action: "listing.updated", before });
    return res.json({ listing: listingView(event.toObject(), await getSales([event._id])) });
  }

  if (!LIVE.includes(event.lifecycle)) {
    throw fail(
      ["submitted", "under_review"].includes(event.lifecycle)
        ? "This listing is being reviewed and cannot be edited until the review is finished"
        : `A ${event.lifecycle} listing cannot be edited`,
      409
    );
  }

  // Live listing: the full check applies, then the admin's reapproval rules decide.
  const data = await parseListing({ ...req.body, listingType: event.listingType }, { strict: true });
  const { reapprovalFields } = await getMarketplaceSettings();
  const material = changedFields(event.toObject(), data, reapprovalFields);

  if (material.length || event.pendingChanges) {
    // The last approved version stays public until an admin approves this one.
    event.pendingChanges = data;
    event.markModified("pendingChanges");
    event.reviewHistory.push({
      action: "edit_submitted",
      from: event.lifecycle,
      to: event.lifecycle,
      by: req.user._id,
      byName: req.user.name,
      role: actorOf(req).role,
      comment: `Needs review: ${material.join(", ") || "earlier pending edit"}`,
      at: new Date(),
    });
    await event.save({ validateBeforeSave: false });
    await audit({ ...scope, resourceLabel: event.title, action: "listing.edit_needs_review", meta: { fields: material } });
    await notifyAdmins({ title: "Listing changes need review", message: `${event.title}: ${material.join(", ")}`, key: `edit:${event._id}:${Date.now()}` });
    return res.json({ listing: listingView(event.toObject(), await getSales([event._id])), needsReview: true, fields: material });
  }

  const moved = await saveEventChanges(event, data);
  await audit({ ...scope, resourceLabel: event.title, action: "listing.updated", before, meta: { movedBookings: moved } });
  res.json({ listing: listingView(event.toObject(), await getSales([event._id])), needsReview: false });
});

/** POST /organizer/listings/:id/action: the organizer's side of the lifecycle. */
export const listingAction = handle(async (req, res) => {
  const event = await findOwn(req, req.params.id);
  const action = String(req.body.action || "");
  const comment = text(req.body.comment, "Comment", { max: 1000 });
  const actor = actorOf(req);
  const from = event.lifecycle;
  let updated;

  if (action === "submit") {
    assertCanCreate(req.org);
    await assertActiveLimit(req.org, event._id);
    if (req.org.status !== "active") {
      throw fail("Your organization must be verified by EpicShow before listings can be submitted", 403, { code: "ORG_NOT_ACTIVE" });
    }
    const data = await parseListing({ ...event.toObject(), listingType: event.listingType }, { strict: true });
    event.set(data);
    await event.save({ validateBeforeSave: false });
    updated = await moveListing(event, "submit", actor, { comment, set: { "review.submittedAt": new Date(), "review.comment": "" } });
    await notifyAdmins({ title: "New listing submitted", message: `${req.org.name} submitted "${event.title}".`, key: `submit:${event._id}:${Date.now()}` });
  } else if (action === "disable") {
    updated = await moveListing(event, "disable", actor, { comment, set: { disabledBy: "organizer" } });
  } else if (action === "enable") {
    if (event.disabledBy === "admin") throw fail("An admin disabled this listing. Contact EpicShow support.", 403);
    updated = await moveListing(event, "enable", actor, { comment, set: { disabledBy: null } });
  } else if (action === "archive") {
    updated = await moveListing(event, "archive", actor, { comment });
  } else if (action === "request_cancel") {
    if (!LIVE.includes(event.lifecycle)) throw fail("Only live listings can be cancelled", 409);
    if (!comment) throw fail("Tell us why the listing needs to be cancelled");
    event.cancellationRequest = { reason: comment, at: new Date(), by: req.user._id };
    event.markModified("cancellationRequest");
    await event.save({ validateBeforeSave: false });
    updated = event;
    await notifyAdmins({ title: "Listing cancellation requested", message: `${req.org.name} asked to cancel "${event.title}".`, key: `cancelreq:${event._id}:${Date.now()}` });
  } else {
    throw fail("Unknown action. Allowed: submit, disable, enable, archive, request_cancel");
  }

  await audit({
    actor,
    organizationId: req.org._id,
    resourceType: "listing",
    resourceId: event._id,
    resourceLabel: event.title,
    action: `listing.${action}`,
    before: { lifecycle: from },
    after: { lifecycle: updated.lifecycle },
    meta: comment ? { comment } : null,
  });
  res.json({ listing: listingView(updated.toObject(), await getSales([updated._id])) });
});

export const deleteDraft = handle(async (req, res) => {
  const event = await findOwn(req, req.params.id);
  if (event.lifecycle !== "draft") throw fail("Only drafts can be deleted. Archive the listing instead.", 409);
  await event.deleteOne();
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "listing", resourceId: event._id, resourceLabel: event.title, action: "listing.deleted" });
  res.json({ success: true });
});

/** Read-only view of the master movie catalogue for screening listings. */
export const searchMovies = handle(async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 60);
  const movies = await Movie.find(q ? { name: new RegExp(escapeRegex(q), "i") } : {})
    .select("name imageUrl language genre runtimeMinutes")
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();
  res.json({ movies });
});

// ---------- inventory ----------

const LOW_STOCK = 0.1;

export const inventory = handle(async (req, res) => {
  const listings = await Event.find({ ...listingScope(req), lifecycle: { $in: ["published", "scheduled", "disabled", "completed"] } })
    .select("title startDateTime lifecycle ticketTypes")
    .sort({ startDateTime: 1 })
    .limit(100)
    .lean();
  const sales = await getSales(listings.map((l) => l._id));

  const rows = listings.map((l) => {
    const sold = sales.get(String(l._id));
    const tiers = l.ticketTypes.map((t) => {
      const key = tierKey(t);
      const soldCount = sold?.tiers.get(key) || 0;
      const remaining = Math.max(t.totalSeats - soldCount, 0);
      return {
        key,
        name: t.name,
        price: t.price,
        capacity: t.totalSeats,
        sold: soldCount,
        remaining,
        low: remaining > 0 && remaining <= Math.ceil(t.totalSeats * LOW_STOCK),
        soldOut: remaining === 0,
      };
    });
    const capacity = tiers.reduce((s, t) => s + t.capacity, 0);
    const soldTotal = tiers.reduce((s, t) => s + t.sold, 0);
    return { id: String(l._id), title: l.title, startDateTime: l.startDateTime, lifecycle: l.lifecycle, capacity, sold: soldTotal, remaining: capacity - soldTotal, tiers };
  });

  res.json({
    listings: rows,
    alerts: rows.flatMap((r) =>
      r.tiers.filter((t) => t.low || t.soldOut).map((t) => ({ listingId: r.id, listing: r.title, tier: t.name, remaining: t.remaining, soldOut: t.soldOut }))
    ),
  });
});

// ---------- bookings & attendees ----------

const maskEmail = (email = "") => email.replace(/^(.).*(@.*)$/, "$1•••$2");
const MAX_EXPORT = 5000;

const bookingRows = async (req, { limit, skip = 0 }) => {
  const scope = await Event.find(listingScope(req)).select("title").lean();
  const titles = new Map(scope.map((e) => [String(e._id), e.title]));
  const filter = { showType: "event", itemId: { $in: [...titles.keys()] } };

  const wanted = idOf(req.query.listing);
  if (wanted) filter.itemId = titles.has(wanted) ? wanted : "none";
  if (["pending", "paid", "failed", "cancelled", "expired"].includes(req.query.status)) filter.status = req.query.status;
  else filter.status = { $in: ["paid", "cancelled"] };
  if (req.query.date) filter.date = String(req.query.date).slice(0, 10);
  const q = String(req.query.q || "").trim();
  if (q) {
    const or = [{ seatIds: q.toUpperCase() }];
    if (idOf(q)) or.push({ _id: q });
    filter.$or = or;
  }

  const [rows, total] = await Promise.all([
    Booking.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Booking.countDocuments(filter),
  ]);

  const showAttendee = permissionsOf(req.member.role).includes("attendee.view");
  const users = showAttendee
    ? await User.find({ _id: { $in: rows.map((r) => r.userId).filter(idOf) } }).select("name email").lean()
    : [];
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const checked = new Set((await CheckIn.find({ bookingId: { $in: rows.map((r) => r._id) } }).select("bookingId").lean()).map((c) => String(c.bookingId)));

  return {
    total,
    rows: rows.map((b) => ({
      id: String(b._id),
      listingId: b.itemId,
      listing: titles.get(String(b.itemId)) || "",
      date: b.date,
      slot: b.slot,
      status: b.status,
      amount: b.amount,
      tickets: b.tickets || [],
      ticketCount: Math.max(b.seatIds?.length || 0, 1),
      createdAt: b.createdAt,
      checkedIn: checked.has(String(b._id)),
      // Attendee details are limited to what running the event needs.
      ...(showAttendee && { attendee: { name: byId.get(String(b.userId))?.name || "", email: maskEmail(byId.get(String(b.userId))?.email) } }),
    })),
  };
};

export const listBookings = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req);
  const { rows, total } = await bookingRows(req, { limit, skip });
  res.json({ bookings: rows, total, page: number, pages: Math.ceil(total / limit) });
});

const csvCell = (value) => {
  const raw = String(value ?? "");
  // Spreadsheet apps run cells that start with these as formulas.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
};

/** POST /organizer/bookings/:id/refund { reason }: cancel one paid booking and refund the buyer's wallet. */
export const refundOneBooking = handle(async (req, res) => {
  const booking = idOf(req.params.id) ? await Booking.findOne({ _id: req.params.id, showType: "event" }) : null;
  const event = booking ? await Event.findOne({ $and: [listingScope(req), { _id: booking.itemId }] }).select("title organizationId") : null;
  if (!booking || !event) throw fail("Booking not found", 404);
  if (booking.status !== "paid") throw fail("Only paid bookings can be refunded", 409);
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (reason.length < 3) throw fail("Tell the buyer why the booking is being refunded");
  if (await wasCheckedIn(booking._id)) throw fail("These tickets were already used for entry, so the booking cannot be refunded", 409);

  const outcome = await refundBooking(booking._id, { reason, title: event.title });
  if (!outcome.refunded) throw fail(outcome.reason === "failed" ? "The refund could not be completed. Try again." : "This booking was just changed. Reload and check.", 409);
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "booking", resourceId: booking._id, resourceLabel: event.title, action: "booking.refunded", after: { amount: outcome.amount, reason } });
  res.json({ ok: true, amount: outcome.amount });
});

export const exportBookings = handle(async (req, res) => {
  const { rows } = await bookingRows(req, { limit: MAX_EXPORT });
  const head = ["Booking", "Listing", "Date", "Time", "Status", "Tickets", "Amount", "Checked in", "Attendee", "Email"];
  const lines = rows.map((r) =>
    [r.id, r.listing, r.date, r.slot, r.status, r.ticketCount, r.amount, r.checkedIn ? "yes" : "no", r.attendee?.name, r.attendee?.email].map(csvCell).join(",")
  );
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "report", action: "bookings.exported", meta: { rows: rows.length } });
  res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="bookings.csv"' });
  res.send([head.map(csvCell).join(","), ...lines].join("\r\n"));
});

// ---------- check-in ----------

/** POST /organizer/checkin { token }: checked against the stored booking, never the QR alone. */
/** A phone scan that was queued offline carries its own time; never trust one from the future or the distant past. */
const scanTime = (value) => {
  if (!value) return null;
  const at = new Date(value);
  const now = Date.now();
  if (Number.isNaN(at.getTime()) || at.getTime() > now + 60 * 1000 || at.getTime() < now - 3 * 24 * 60 * 60 * 1000) return null;
  return at;
};

/** The whole admission check. Returns { status, body } so one scan or a queue of them can share it. */
const admit = async (req, raw, at = null) => {
  // The QR holds a verify URL; accept either the URL or the bare token.
  const token = String(raw || "").split("/").pop().split("?")[0];
  const parsed = readTicketToken(token);
  const fake = { status: 400, body: { result: "invalid", reason: "Not a genuine EpicShow event ticket" } };
  if (!parsed || parsed.kind === "s") return fake;

  // A seat pass admits only its own seats; the booking's code admits the ones not passed on.
  const pass = parsed.kind === "p" ? await findPass(parsed.bookingId) : null;
  if (parsed.kind === "p" && !pass) return { status: 409, body: { result: "invalid", reason: "This seat pass was withdrawn" } };
  if (pass && pass.kind !== "b") return fake;

  const ticket = await findTicket("b", pass?.bookingId || parsed.bookingId);
  const booking = ticket?.booking;
  if (!booking || booking.showType !== "event") return { status: 404, body: { result: "invalid", reason: "Ticket not found" } };

  // The listing must belong to this organization and, for staff, be one assigned to them.
  // These lookups do not depend on each other, so run them together.
  const [event, holder, passes] = await Promise.all([
    Event.findOne({ $and: [listingScope(req), { _id: booking.itemId }] }).select("title").lean(),
    idOf(booking.userId) ? User.findById(booking.userId).select("name email").lean() : null,
    pass ? [] : activePasses(booking._id),
  ]);
  if (!event) return { status: 403, body: { result: "wrong_event", reason: "This ticket is not for one of your assigned listings" } };
  if (!ticket.valid) return { status: 409, body: { result: "invalid", reason: ticket.reason, listing: event.title } };

  const mine = pass ? pass.seats : unsharedSeats(booking, passes);
  if (!mine.length) return { status: 409, body: { result: "invalid", reason: "These seats were sent to others as passes", listing: event.title } };

  const name = holder?.name || "Guest";
  const who = (seats) => ({
    attendee: { name: pass ? `${pass.name || "Guest"} (from ${name})` : name, email: maskEmail(holder?.email) },
    categories: categoriesOf(booking, seats).map(({ name: tier, quantity }) => ({ name: tier, quantity })),
  });
  const tiers = seatTiers(booking);

  // Two passes of one booking can be scanned at the same moment before any record exists; the loser tries again.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const record = await CheckIn.findOne({ bookingId: booking._id }).lean();
    // A record without a seat list was made before passes existed: the whole booking is in.
    const inside = new Set(record ? (record.seatsIn?.length ? record.seatsIn : mine) : []);
    const entering = mine.filter((seat) => !inside.has(seat));
    if (!entering.length) {
      return { status: 409, body: { result: "duplicate", reason: "Already checked in", at: record.scannedAt, by: record.scannedByName, listing: event.title, ...who(mine) } };
    }
    try {
      // Adds the seats only if none of them is already in, so a second scan fails even if two arrive together.
      await CheckIn.updateOne(
        { bookingId: booking._id, "seatsIn.0": { $exists: true }, seatsIn: { $nin: entering } },
        {
          $addToSet: { seatsIn: { $each: entering } },
          $push: { seatKeys: { $each: entering.map((seat) => tiers.get(seat)).filter(Boolean) } },
          $inc: { ticketCount: entering.length },
          $setOnInsert: {
            listingId: event._id,
            organizationId: req.org._id,
            scannedBy: req.scanner ? null : req.user._id,
            scannerStaffId: req.scanner ? req.scanner._id : null,
            scannedByName: req.user.name || "",
            scannedAt: at || new Date(),
            offline: Boolean(at),
          },
        },
        { upsert: true, timestamps: false }
      );
    } catch (error) {
      if (error?.code !== 11000) throw error;
      continue;
    }
    return { status: 200, body: { result: "ok", listing: event.title, ...who(entering), tickets: entering.length, seats: entering.filter((s) => s !== "ENTRY"), date: booking.date, slot: booking.slot } };
  }
  return { status: 409, body: { result: "duplicate", reason: "Already checked in", listing: event.title, ...who(mine) } };
};

export const checkIn = handle(async (req, res) => {
  const { status, body } = await admit(req, req.body.token);
  res.status(status).json(body);
});

/**
 * POST /scanner/checkin/batch  { scans: [{ id, token, at }] }
 * Scans a phone queued while it had no signal. They are checked one by one in the order they were taken, and
 * each answer carries the client's id so a retried upload can never be mistaken for a new scan.
 */
export const checkInBatch = handle(async (req, res) => {
  const scans = (Array.isArray(req.body.scans) ? req.body.scans : []).slice(0, 200);
  const results = [];
  for (const scan of scans) {
    const { status, body } = await admit(req, scan?.token, scanTime(scan?.at));
    results.push({ id: String(scan?.id ?? ""), httpStatus: status, ...body });
  }
  res.json({ results });
});

/**
 * GET /scanner/offline-pack
 * What a phone needs to verify tickets for its assigned events with no signal: a fingerprint of every paid
 * ticket (not the ticket itself, so it cannot be used to forge one), the holder's name and the categories.
 */
export const offlinePack = handle(async (req, res) => {
  const listings = await Event.find(listingScope(req)).select("title").lean();
  const ids = listings.map((l) => String(l._id));
  const bookings = ids.length
    ? await Booking.find({ showType: "event", status: "paid", itemId: { $in: ids } }).select("_id itemId userId seatIds tickets").limit(20000).lean()
    : [];
  const bookingIds = bookings.map((b) => b._id);
  const [paid, done, users, passes] = await Promise.all([
    Payment.find({ bookingId: { $in: bookingIds }, status: "success" }).select("bookingId").lean(),
    CheckIn.find({ bookingId: { $in: bookingIds } }).select("bookingId seatsIn").lean(),
    User.find({ _id: { $in: [...new Set(bookings.map((b) => String(b.userId)).filter(Boolean))] } }).select("name").lean(),
    TicketPass.find({ bookingId: { $in: bookingIds }, revokedAt: null }).lean(),
  ]);
  const paidSet = new Set(paid.map((p) => String(p.bookingId)));
  const inside = new Map(done.map((d) => [String(d.bookingId), d.seatsIn]));
  const names = new Map(users.map((u) => [String(u._id), u.name]));
  const shared = new Map();
  for (const p of passes) shared.set(String(p.bookingId), [...(shared.get(String(p.bookingId)) || []), p]);

  const tickets = bookings
    .filter((b) => paidSet.has(String(b._id)))
    .flatMap((b) => {
      const id = String(b._id);
      const seatsIn = inside.get(id);
      const holder = names.get(String(b.userId)) || "Guest";
      const entry = (kind, codeId, seats, label) => ({
        h: crypto.createHash("sha256").update(createTicketToken(kind, codeId)).digest("hex").slice(0, 16),
        l: String(b.itemId),
        n: label,
        c: categoriesOf(b, seats).map((t) => `${t.name} x${t.quantity}`).join(", "),
        t: seats.length,
        // A record without a seat list means everyone on the booking is already in.
        ci: inside.has(id) && (!seatsIn?.length || seats.every((s) => seatsIn.includes(s))),
      });
      const own = unsharedSeats(b, shared.get(id) || []);
      return [
        ...(own.length ? [entry("b", b._id, own, holder)] : []),
        ...(shared.get(id) || []).map((p) => entry("p", p._id, p.seats, `${p.name || "Guest"} (from ${holder})`)),
      ];
    });
  res.json({ generatedAt: new Date().toISOString(), listings: listings.map((l) => ({ id: String(l._id), title: l.title })), tickets });
});

export const checkInStats = handle(async (req, res) => {
  const listings = await Event.find(listingScope(req)).select("title ticketTypes").lean();
  const ids = listings.map((l) => l._id);
  const [admitted, sold, soldTiers, admittedTiers] = await Promise.all([
    CheckIn.aggregate([{ $match: { listingId: { $in: ids } } }, { $group: { _id: "$listingId", checkedIn: { $sum: 1 }, tickets: { $sum: "$ticketCount" } } }]),
    Booking.aggregate([
      { $match: { showType: "event", status: "paid", itemId: { $in: ids.map(String) } } },
      { $group: { _id: "$itemId", bookings: { $sum: 1 }, tickets: { $sum: { $max: [{ $size: { $ifNull: ["$seatIds", []] } }, 1] } } } },
    ]),
    // Per ticket category: what was sold, and what has actually come through the door.
    Booking.aggregate([
      { $match: { showType: "event", status: "paid", itemId: { $in: ids.map(String) } } },
      { $unwind: "$tickets" },
      { $group: { _id: { l: "$itemId", k: "$tickets.key" }, name: { $first: "$tickets.name" }, qty: { $sum: "$tickets.quantity" } } },
    ]),
    CheckIn.aggregate([
      { $match: { listingId: { $in: ids } } },
      { $lookup: { from: Booking.collection.name, localField: "bookingId", foreignField: "_id", as: "b" } },
      { $unwind: "$b" },
      // Older records have no seat list, so the whole booking counts.
      { $project: { listingId: 1, rows: { $cond: [{ $gt: [{ $size: { $ifNull: ["$seatKeys", []] } }, 0] }, { $map: { input: "$seatKeys", as: "k", in: { key: "$$k", quantity: 1 } } }, { $ifNull: ["$b.tickets", []] }] } } },
      { $unwind: "$rows" },
      { $group: { _id: { l: "$listingId", k: "$rows.key" }, qty: { $sum: "$rows.quantity" } } },
    ]),
  ]);
  const a = new Map(admitted.map((r) => [String(r._id), r]));
  const s = new Map(sold.map((r) => [String(r._id), r]));
  res.json({
    listings: listings.map((l) => {
      const id = String(l._id);
      const into = new Map(admittedTiers.filter((r) => String(r._id.l) === id).map((r) => [r._id.k, r.qty]));
      const categories = soldTiers
        .filter((r) => String(r._id.l) === id)
        .map((r) => ({ key: r._id.k, name: r.name || r._id.k, sold: r.qty, checkedIn: into.get(r._id.k) || 0 }));
      return {
        id,
        title: l.title,
        bookings: s.get(id)?.bookings || 0,
        tickets: s.get(id)?.tickets || 0,
        checkedInBookings: a.get(id)?.checkedIn || 0,
        checkedInTickets: a.get(id)?.tickets || 0,
        categories,
      };
    }),
  });
});

/**
 * GET /organizer/checkin/entries?listing=&category=&q=&page=&limit=  (also ?format=csv)
 * Everyone admitted: who they are, what they bought and who scanned them. The attendee's
 * email is masked; the name is what door staff need to verify the person.
 */
export const checkInEntries = handle(async (req, res) => {
  const scope = await Event.find(listingScope(req)).select("title").lean();
  const titles = new Map(scope.map((e) => [String(e._id), e.title]));
  const wanted = idOf(req.query.listing);
  const ids = wanted ? (titles.has(wanted) ? [new mongoose.Types.ObjectId(wanted)] : []) : scope.map((e) => e._id);
  const csv = req.query.format === "csv";
  if (csv && !permissionsOf(req.member.role).includes("report.export")) throw fail("Your role cannot export", 403);
  const { limit, number, skip } = pageOf(req, csv ? 5000 : 50);
  const category = String(req.query.category || "").trim();
  const q = String(req.query.q || "").trim();

  const stages = [
    { $match: { listingId: { $in: ids } } },
    { $sort: { scannedAt: -1 } },
    { $lookup: { from: Booking.collection.name, localField: "bookingId", foreignField: "_id", as: "b" } },
    { $unwind: "$b" },
  ];
  if (category) stages.push({ $match: { "b.tickets.key": category } });
  if (q) {
    const hits = await User.find({ name: { $regex: escapeRegex(q), $options: "i" } }).select("_id").limit(200).lean();
    stages.push({ $match: { $or: [{ "b.userId": { $in: hits.map((u) => String(u._id)) } }, { "b.seatIds": q.toUpperCase() }] } });
  }
  const [out] = await CheckIn.aggregate([...stages, { $facet: { rows: [{ $skip: csv ? 0 : skip }, { $limit: limit }], total: [{ $count: "n" }] } }]);
  const rows = out?.rows || [];
  const users = await User.find({ _id: { $in: rows.map((r) => r.b.userId).filter(idOf) } }).select("name email").lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));

  const entries = rows.map((r) => {
    const user = byId.get(String(r.b.userId));
    return {
      id: String(r._id),
      bookingId: String(r.bookingId),
      scannedAt: r.scannedAt,
      scannedBy: r.scannedByName,
      listingId: String(r.listingId),
      listing: titles.get(String(r.listingId)) || "",
      ticketCount: r.ticketCount,
      seats: r.seatsIn?.length ? r.seatsIn.filter((s) => s !== "ENTRY") : r.b.seatIds || [],
      date: r.b.date,
      slot: r.b.slot,
      categories: r.seatsIn?.length ? categoriesOf(r.b, r.seatsIn) : (r.b.tickets || []).map((t) => ({ key: t.key, name: t.name, quantity: t.quantity })),
      attendee: { name: user?.name || "Guest", email: maskEmail(user?.email) },
    };
  });

  if (csv) {
    const head = ["Scanned at", "Event", "Attendee", "Email", "Categories", "Tickets", "Seats", "Scanned by", "Booking"];
    const lines = entries.map((e) =>
      [new Date(e.scannedAt).toISOString(), e.listing, e.attendee.name, e.attendee.email, e.categories.map((c) => `${c.name} x${c.quantity}`).join("; "), e.ticketCount, e.seats.join(" "), e.scannedBy, e.bookingId].map(csvCell).join(",")
    );
    await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "report", action: "checkins.exported", meta: { rows: entries.length } });
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="entries.csv"' });
    return res.send([head.map(csvCell).join(","), ...lines].join("\r\n"));
  }
  return res.json({ total: out?.total?.[0]?.n || 0, page: number, entries });
});

// ---------- overview, analytics, earnings ----------

export const overview = handle(async (req, res) => {
  const days = Math.min(Math.max(Number.parseInt(req.query.days, 10) || 30, 1), 365);
  const filter = listingScope(req);
  const ids = (await Event.find(filter).select("_id").lean()).map((e) => String(e._id));
  const only = idOf(req.query.listing);
  const scoped = only && ids.includes(only) ? [only] : ids;
  const from = new Date(Date.now() - days * 86400000);

  const [counts, sales, series, all] = await Promise.all([
    Event.aggregate([{ $match: filter }, { $group: { _id: "$lifecycle", n: { $sum: 1 } } }]),
    salesSummary(scoped, { from }),
    trend(scoped, days),
    salesSummary(scoped),
  ]);
  const count = (...states) => counts.filter((c) => states.includes(c._id)).reduce((t, c) => t + c.n, 0);

  const perms = permissionsOf(req.member.role);
  const canSeeMoney = perms.includes("payout.view") || perms.includes("analytics.view");
  const rate = await commissionRateFor(req.org);
  const upcoming = await Event.find({ ...filter, lifecycle: { $in: ["published", "scheduled"] }, startDateTime: { $gt: new Date() } })
    .select("title startDateTime")
    .sort({ startDateTime: 1 })
    .limit(5)
    .lean();
  const flagged = await Event.find({ ...filter, lifecycle: { $in: ["changes_requested", "rejected"] } }).select("title lifecycle review").limit(5).lean();

  res.json({
    days,
    listings: { active: count("published", "scheduled"), draft: count("draft"), pending: count("submitted", "under_review"), needsAttention: count("changes_requested", "rejected") },
    sales: canSeeMoney
      ? { grossSales: sales.grossSales, commissionRate: rate, estimatedCommission: money((sales.grossSales * rate) / 100), estimatedNet: money(sales.grossSales - (sales.grossSales * rate) / 100) }
      : null,
    bookings: sales.bookings,
    tickets: sales.tickets,
    lifetime: canSeeMoney ? all : { bookings: all.bookings, tickets: all.tickets },
    trend: canSeeMoney ? series : series.map(({ revenue, ...rest }) => rest),
    upcoming,
    adminComments: flagged.map((f) => ({ id: String(f._id), title: f.title, lifecycle: f.lifecycle, comment: f.review?.comment || "" })),
  });
});

export const analytics = handle(async (req, res) => {
  const listings = await Event.find(listingScope(req)).select("title ticketTypes").lean();
  const sales = await getSales(listings.map((e) => e._id));
  const categories = [];
  for (const event of listings) {
    const sold = sales.get(String(event._id));
    for (const tier of event.ticketTypes || []) {
      const count = sold?.tiers.get(tierKey(tier)) || 0;
      if (count) categories.push({ listing: event.title, tier: tier.name, sold: count, revenue: money(count * tier.price) });
    }
  }
  categories.sort((a, b) => b.revenue - a.revenue);
  const cancelled = await Booking.countDocuments({ showType: "event", status: "cancelled", itemId: { $in: listings.map((e) => String(e._id)) } });
  res.json({ ticketCategories: categories.slice(0, 20), cancelledBookings: cancelled });
});

export const payoutInvoice = handle(async (req, res) => {
  const payout = idOf(req.params.id) ? await OrganizerPayout.findOne({ _id: req.params.id, organizationId: req.org._id }) : null;
  if (!payout) throw fail("Settlement not found", 404);
  res.type("html").send(await renderInvoice(payout));
});

export const earnings = handle(async (req, res) => {
  const rate = await commissionRateFor(req.org);
  res.json({ earnings: await earningsFor(req.org, rate) });
});

// ---------- team ----------

export const listTeam = handle(async (req, res) => {
  const members = await OrganizationMember.find({ organizationId: req.org._id }).populate("userId", "name email lastLogin").sort({ createdAt: 1 }).lean();
  res.json({
    roles: ORG_ROLES,
    members: members.map((m) => ({
      id: String(m._id),
      role: m.role,
      status: m.status,
      listingIds: (m.listingIds || []).map(String),
      user: { id: String(m.userId?._id), name: m.userId?.name, email: m.userId?.email, lastLogin: m.userId?.lastLogin },
    })),
  });
});

// Only this organization's own listings can be assigned to a member.
const memberListings = async (req, ids) => {
  const wanted = (Array.isArray(ids) ? ids : []).map(idOf).filter(Boolean);
  if (!wanted.length) return [];
  return (await Event.find({ organizationId: req.org._id, _id: { $in: wanted } }).select("_id").lean()).map((e) => e._id);
};

export const addMember = handle(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const role = String(req.body.role || "");
  if (!ORG_ROLES.includes(role) || role === "owner") throw fail("Choose a role for the new member");
  const user = email ? await User.findOne({ email }) : null;
  if (!user) throw fail("No EpicShow account uses that email. Ask them to sign up first.", 404);
  if (user.role === "admin") throw fail("Admin accounts cannot join an organization", 403);
  if (await OrganizationMember.exists({ organizationId: req.org._id, userId: user._id })) throw fail("That person is already on your team", 409);

  const member = await OrganizationMember.create({
    organizationId: req.org._id,
    userId: user._id,
    role,
    listingIds: await memberListings(req, req.body.listingIds),
    invitedBy: req.user._id,
  });
  // Team members sign in with their own account; "organizer" is what opens the workspace link.
  if (user.role === "user") await User.updateOne({ _id: user._id, role: "user" }, { $set: { role: "organizer" } });
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "team", resourceId: member._id, resourceLabel: user.email, action: "team.member_added", after: { role } });
  await notifyOne(user._id, { title: "You were added to a team", message: `${req.org.name} added you as ${role.replace("_", " ")}.`, key: `team:${member._id}` });
  res.status(201).json({ id: String(member._id) });
});

export const updateMember = handle(async (req, res) => {
  const member = await OrganizationMember.findOne({ _id: idOf(req.params.id), organizationId: req.org._id });
  if (!member) throw fail("Team member not found", 404);
  if (member.role === "owner") throw fail("The owner's access cannot be changed", 403);
  const before = { role: member.role, status: member.status };

  if (req.body.role !== undefined) {
    if (!ORG_ROLES.includes(req.body.role) || req.body.role === "owner") throw fail("Choose a valid role");
    member.role = req.body.role;
  }
  if (req.body.status !== undefined) {
    if (!["active", "disabled"].includes(req.body.status)) throw fail("Status must be active or disabled");
    member.status = req.body.status;
  }
  if (req.body.listingIds !== undefined) member.listingIds = await memberListings(req, req.body.listingIds);
  await member.save();
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "team", resourceId: member._id, action: "team.member_updated", before, after: { role: member.role, status: member.status } });
  res.json({ success: true });
});

export const removeMember = handle(async (req, res) => {
  const member = await OrganizationMember.findOne({ _id: idOf(req.params.id), organizationId: req.org._id });
  if (!member) throw fail("Team member not found", 404);
  if (member.role === "owner") throw fail("The owner cannot be removed", 403);
  await member.deleteOne();
  await audit({ actor: actorOf(req), organizationId: req.org._id, resourceType: "team", resourceId: member._id, action: "team.member_removed", before: { role: member.role } });
  res.json({ success: true });
});

export const activity = handle(async (req, res) => {
  const { limit, number, skip } = pageOf(req);
  const filter = { organizationId: req.org._id };
  const [logs, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select("-before -after").lean(),
    AuditLog.countDocuments(filter),
  ]);
  res.json({ logs, total, page: number, pages: Math.max(Math.ceil(total / limit), 1) });
});
