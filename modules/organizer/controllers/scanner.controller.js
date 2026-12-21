import Organization from "../models/Organization.js";
import ScannerStaff from "../models/ScannerStaff.js";
import Event from "../../event/models/Event.js";
import { fail } from "../services/access.js";
import { audit } from "../services/audit.js";
import { decryptSecret, encryptSecret } from "../../auth/service/admin-totp.service.js";
import {
  cleanStaffId, clearFailures, ensureScanCode, hashStaffId, lockedOut, lookupStaffId, newScanCode, newStaffId, normalizeName, readSession, recordFailure, sameName, signSession,
} from "../services/scanner.js";
import { handle, idOf } from "./organizer.controller.js";

const DENIED = "Those details do not match. Check your name and staff ID with your organizer.";
const ownerActor = (req) => ({ id: req.user._id, name: req.user.name || "", role: req.member.role });

// ---------- door staff side ----------

/**
 * POST /scanner/login { name, staffId, code? }. No EpicShow account is involved. With the organizer's scanner
 * link the code narrows the search to that organization; without it the staff ID alone identifies it.
 */
export const login = handle(async (req, res) => {
  const code = String(req.body.code || "").trim();
  const name = String(req.body.name || "");
  const staffId = cleanStaffId(req.body.staffId);
  if (!name.trim() || !staffId) throw fail("Enter your name and staff ID");

  // Guesses are limited by where they come from and by who they claim to be.
  const ipKey = `ip:${req.ip}:${code}`;
  const targetKey = code ? `code:${code}` : `name:${normalizeName(name)}`;
  if (lockedOut(ipKey, targetKey)) throw fail("Too many failed attempts. Wait a few minutes and try again.", 429);

  let org = null;
  let staff = null;
  if (code) {
    org = await Organization.findOne({ scanCode: code }).select("name status scanCode").lean();
    staff = org ? await ScannerStaff.findOne({ organizationId: org._id, idHash: hashStaffId(org._id, staffId), enabled: true }).lean() : null;
  } else {
    staff = await ScannerStaff.findOne({ idLookup: lookupStaffId(staffId), enabled: true }).lean();
    org = staff ? await Organization.findById(staff.organizationId).select("name status scanCode").lean() : null;
  }
  if (!org || !staff || !sameName(staff.name, name)) {
    recordFailure(ipKey, targetKey);
    throw fail(DENIED, 401);
  }
  if (org.status !== "active") throw fail("This organizer account is not active right now.", 403);

  clearFailures(ipKey);
  await ScannerStaff.updateOne({ _id: staff._id }, { $set: { lastUsedAt: new Date() } });
  await audit({ actor: { id: null, name: staff.name, role: "scanner" }, organizationId: org._id, resourceType: "scanner", resourceId: staff._id, resourceLabel: staff.name, action: "scanner.signed_in" });
  res.json({ token: signSession(staff), staff: { name: staff.name, role: "scanner" }, organization: { name: org.name }, scanCode: await ensureScanCode(org) });
});

/** Authenticates a scanner session and presents the staff member as a check-in-only member. */
export const scannerAuth = async (req, res, next) => {
  try {
    const header = String(req.headers.authorization || "");
    const session = header.startsWith("Bearer ") ? readSession(header.slice(7)) : null;
    if (!session) return res.status(401).json({ message: "Your scanner session has ended. Sign in again.", code: "SCANNER_SESSION" });

    const staff = await ScannerStaff.findById(session.s).lean();
    const org = staff ? await Organization.findById(staff.organizationId).lean() : null;
    const valid = staff && org && String(staff.organizationId) === session.o && staff.enabled && staff.idHash.slice(0, 16) === session.h;
    if (!valid) return res.status(401).json({ message: "Your scanner access was changed. Sign in again.", code: "SCANNER_SESSION" });

    req.scanner = staff;
    req.user = { name: staff.name };
    req.org = org;
    // Same shape the check-in code already scopes by: check-in only, assigned listings only.
    req.member = { _id: staff._id, role: "checkin_staff", listingIds: staff.listingIds || [], organizationId: org._id };
    return next();
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Something went wrong" });
  }
};

export const me = handle(async (req, res) => {
  res.json({ staff: { name: req.scanner.name, role: "scanner" }, organization: { name: req.org.name } });
});

// ---------- owner side: manage door staff and the link ----------

/** Null for IDs made before they were kept: those need a new ID before they can be shown. */
const readableId = (s) => {
  if (!s.idSecret) return null;
  try { return decryptSecret(s.idSecret); } catch { return null; }
};

const staffView = (s) => ({ staffId: readableId(s), id: String(s._id), name: s.name, enabled: s.enabled, listingIds: (s.listingIds || []).map(String), lastUsedAt: s.lastUsedAt, createdAt: s.createdAt });

// Only this organization's own listings can be assigned.
const ownListings = async (req, ids) => {
  const wanted = (Array.isArray(ids) ? ids : []).map(idOf).filter(Boolean);
  if (!wanted.length) return [];
  return (await Event.find({ organizationId: req.org._id, _id: { $in: wanted } }).select("_id").lean()).map((e) => e._id);
};

const cleanName = (value) => String(value || "").replace(/\s+/g, " ").trim().slice(0, 80);

/** Creates a staff ID not used by any other door staff, and everything stored about it. */
const freshId = async (orgId) => {
  for (let i = 0; i < 20; i += 1) {
    const staffId = newStaffId();
    const idLookup = lookupStaffId(staffId);
    if (await ScannerStaff.exists({ $or: [{ idLookup }, { organizationId: orgId, idHash: hashStaffId(orgId, staffId) }] })) continue;
    return { staffId, fields: { idHash: hashStaffId(orgId, staffId), idLookup, idSecret: encryptSecret(staffId) } };
  }
  throw fail("Could not create a staff ID. Try again.", 500);
};

export const listScannerStaff = handle(async (req, res) => {
  const [staff, scanCode] = await Promise.all([ScannerStaff.find({ organizationId: req.org._id }).sort({ createdAt: 1 }).lean(), ensureScanCode(req.org)]);
  res.json({ scanCode, staff: staff.map(staffView) });
});

export const addScannerStaff = handle(async (req, res) => {
  const name = cleanName(req.body.name);
  if (name.length < 2) throw fail("Enter the staff member's name");
  if (await ScannerStaff.countDocuments({ organizationId: req.org._id }) >= 100) throw fail("You have reached the limit of 100 door staff", 400);
  const { staffId, fields } = await freshId(req.org._id);
  const staff = await ScannerStaff.create({
    organizationId: req.org._id, name, ...fields, listingIds: await ownListings(req, req.body.listingIds), createdBy: req.user._id,
  });
  await audit({ actor: ownerActor(req), organizationId: req.org._id, resourceType: "scanner", resourceId: staff._id, resourceLabel: name, action: "scanner.staff_added" });
  res.status(201).json({ staff: staffView(staff), staffId });
});

export const updateScannerStaff = handle(async (req, res) => {
  const staff = await ScannerStaff.findOne({ _id: idOf(req.params.id), organizationId: req.org._id });
  if (!staff) throw fail("Door staff member not found", 404);
  if (req.body.name !== undefined) {
    const name = cleanName(req.body.name);
    if (name.length < 2) throw fail("Enter the staff member's name");
    staff.name = name;
  }
  if (req.body.enabled !== undefined) staff.enabled = Boolean(req.body.enabled);
  if (req.body.listingIds !== undefined) staff.listingIds = await ownListings(req, req.body.listingIds);
  let staffId = null;
  if (req.body.newId) {
    const fresh = await freshId(req.org._id);
    staffId = fresh.staffId;
    staff.set(fresh.fields); // the new hash ends any signed-in session
  }
  await staff.save();
  await audit({ actor: ownerActor(req), organizationId: req.org._id, resourceType: "scanner", resourceId: staff._id, resourceLabel: staff.name, action: staffId ? "scanner.id_reissued" : "scanner.staff_updated", meta: { enabled: staff.enabled } });
  res.json({ staff: staffView(staff), ...(staffId && { staffId }) });
});

export const removeScannerStaff = handle(async (req, res) => {
  const staff = await ScannerStaff.findOneAndDelete({ _id: idOf(req.params.id), organizationId: req.org._id });
  if (!staff) throw fail("Door staff member not found", 404);
  await audit({ actor: ownerActor(req), organizationId: req.org._id, resourceType: "scanner", resourceId: staff._id, resourceLabel: staff.name, action: "scanner.staff_removed" });
  res.json({ success: true });
});

export const resetScanLink = handle(async (req, res) => {
  const scanCode = newScanCode();
  await Organization.updateOne({ _id: req.org._id }, { $set: { scanCode } });
  await audit({ actor: ownerActor(req), organizationId: req.org._id, resourceType: "organization", resourceId: req.org._id, action: "scanner.link_reset" });
  res.json({ scanCode });
});
