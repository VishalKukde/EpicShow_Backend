// Door-staff scanner access. Staff sign in on a phone with their name and a staff ID
// set by the organization owner. This is separate from a normal EpicShow login and can
// only check tickets in, for the listings assigned to that member.
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import Organization from "../models/Organization.js";

const secret = () => process.env.JWT_SECRET || "";
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

export const newScanCode = () => crypto.randomBytes(9).toString("base64url");

/** Five characters, always a mix of letters and numbers. */
export const newStaffId = () => {
  for (;;) {
    const id = Array.from({ length: 5 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
    if (/[A-Z]/.test(id) && /\d/.test(id)) return id;
  }
};

export const cleanStaffId = (value) => String(value || "").trim().toUpperCase().replace(/\s+/g, "");

/** Only a keyed hash is stored, so a database leak does not expose staff IDs. */
export const hashStaffId = (organizationId, staffId) =>
  crypto.createHmac("sha256", secret()).update(`${organizationId}:${cleanStaffId(staffId)}`).digest("hex");

/** Finds a staff ID across every organization, for signing in without the scanner link. */
export const lookupStaffId = (staffId) => crypto.createHmac("sha256", secret()).update(`staff-lookup:${cleanStaffId(staffId)}`).digest("hex");

export const normalizeName = (v) => String(v || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export const sameName = (a, b) => {
  const norm = normalizeName;
  return Boolean(norm(a)) && norm(a) === norm(b);
};

const SESSION_HOURS = 12;

export const signSession = (staff) =>
  jwt.sign({ scope: "scanner", s: String(staff._id), o: String(staff.organizationId), h: staff.idHash.slice(0, 16) }, secret(), { expiresIn: `${SESSION_HOURS}h` });

export const readSession = (token) => {
  try {
    const payload = jwt.verify(token, secret());
    return payload?.scope === "scanner" ? payload : null;
  } catch {
    return null;
  }
};

// Failed sign-ins are counted per source and per staff ID attempt target, in memory.
const fails = new Map();
const WINDOW = 15 * 60 * 1000;
const LIMIT = 8;
const stamp = (key) => {
  const now = Date.now();
  const row = fails.get(key);
  if (!row || now >= row.resetAt) {
    const fresh = { count: 0, resetAt: now + WINDOW };
    fails.set(key, fresh);
    return fresh;
  }
  return row;
};
export const lockedOut = (...keys) => keys.some((k) => stamp(k).count >= LIMIT);
export const recordFailure = (...keys) => keys.forEach((k) => (stamp(k).count += 1));
export const clearFailures = (...keys) => keys.forEach((k) => fails.delete(k));

export const ensureScanCode = async (org) => {
  if (org.scanCode) return org.scanCode;
  const scanCode = newScanCode();
  await Organization.updateOne({ _id: org._id, scanCode: { $exists: false } }, { $set: { scanCode } });
  return (await Organization.findById(org._id).select("scanCode").lean()).scanCode;
};
