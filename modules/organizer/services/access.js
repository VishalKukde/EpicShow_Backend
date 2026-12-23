// Who may do what inside an organization. Everything here is derived from the
// signed-in user's stored membership; ids sent by the client only ever choose
// between memberships the user really has.
import OrganizationMember from "../models/OrganizationMember.js";
import "../models/Organization.js";

export const fail = (message, statusCode = 400, extra = {}) =>
  Object.assign(new Error(message), { statusCode, ...extra });

export const PERMISSIONS = [
  "org.update",
  "listing.create",
  "listing.update",
  "listing.submit",
  "listing.disable",
  "booking.view",
  "ticket.manage",
  "attendee.view",
  "checkin.manage",
  "analytics.view",
  "payout.view",
  "report.export",
  "team.manage",
  "coupon.manage",
  "refund.manage",
  "food.view",
  "food.fulfil",
  "food.manage",
  "food.report",
];

const OPERATIONS = [
  "listing.create",
  "listing.update",
  "listing.submit",
  "listing.disable",
  "booking.view",
  "ticket.manage",
  "attendee.view",
  "checkin.manage",
  "analytics.view",
];

export const ROLE_PERMISSIONS = {
  owner: PERMISSIONS,
  manager: [...OPERATIONS, "payout.view", "report.export", "coupon.manage", "refund.manage", "food.view", "food.fulfil", "food.manage", "food.report"],
  event_manager: OPERATIONS,
  checkin_staff: ["checkin.manage", "food.view", "food.fulfil"],
  finance_manager: ["booking.view", "analytics.view", "payout.view", "report.export", "food.view", "food.report"],
};

/** These roles only reach the listings they were assigned. */
const ASSIGNED_ONLY = new Set(["event_manager", "checkin_staff"]);

export const permissionsOf = (role) => ROLE_PERMISSIONS[role] || [];
export const isAssignedOnly = (role) => ASSIGNED_ONLY.has(role);

export const loadMemberships = async (userId) => {
  const rows = await OrganizationMember.find({ userId, status: "active" })
    .populate("organizationId")
    .sort({ createdAt: 1 })
    .lean();
  return rows.filter((row) => row.organizationId);
};

/** Picks the membership to act under. The header can only select one the user holds. */
export const pickMembership = (memberships, wantedId) =>
  memberships.find((row) => String(row.organizationId._id) === String(wantedId || "")) || memberships[0] || null;

/** Loads req.org and req.member from the database. Use after the auth middleware. */
export const organizerContext = async (req, res, next) => {
  const memberships = await loadMemberships(req.user._id);
  const membership = pickMembership(memberships, req.headers["x-organization-id"]);
  if (!membership) {
    return res.status(403).json({ message: "You are not part of an organizer account", code: "NO_ORGANIZATION" });
  }

  req.org = membership.organizationId;
  req.member = { ...membership, organizationId: membership.organizationId._id };
  return next();
};

const STATUS_MESSAGE = {
  pending: "Your organization is waiting for admin verification",
  suspended: "Your organization is suspended. Contact EpicShow support.",
  deactivated: "This organization has been deactivated",
};

/**
 * Permission gate. `write` actions need an active organization, so a suspended
 * organizer can look but not change anything. `allowPending` lets an organization
 * that is still awaiting verification prepare its profile and drafts; submitting
 * for review is gated separately in the controller.
 */
export const can = (permission, { write = false, allowPending = false } = {}) => (req, res, next) => {
  if (!permissionsOf(req.member.role).includes(permission)) {
    return res.status(403).json({ message: "Your role does not allow this action" });
  }
  const blocked = req.org.status === "active" || (allowPending && req.org.status === "pending") ? false : write;
  if (req.org.status === "deactivated" || blocked) {
    return res.status(403).json({ message: STATUS_MESSAGE[req.org.status], code: "ORG_NOT_ACTIVE" });
  }
  return next();
};

/** Mongo filter for the listings this member may touch. Always pins the organization. */
export const listingScope = (req) => {
  const filter = { organizationId: req.org._id, lifecycle: { $exists: true } };
  if (isAssignedOnly(req.member.role)) filter._id = { $in: req.member.listingIds || [] };
  return filter;
};

export const actorOf = (req) => ({
  id: req.user._id,
  name: req.user.name || "",
  role: req.user.role === "admin" && !req.member ? "admin" : req.member?.role || req.user.role,
});
