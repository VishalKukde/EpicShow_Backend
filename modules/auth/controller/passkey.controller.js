import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import asyncHandler from "../../../utils/asyncHandler.js";
import User from "../../user/model/User.js";
import Passkey from "../model/Passkey.js";
import PasskeyChallenge from "../model/PasskeyChallenge.js";
import { parseUserAgent } from "../../../utils/parseUserAgent.js";
import { startSession } from "./auth.controller.js";

const CHALLENGE_MS = 5 * 60 * 1000;
const MAX_PER_USER = 10;

// The CORS rules have already refused any origin that is not ours, so the one on the request can be trusted.
const siteOf = (req) => {
  const origin = req.get("origin");
  return origin ? { origin, rpID: new URL(origin).hostname } : null;
};

const saveChallenge = (challenge, type, userId = null) =>
  PasskeyChallenge.create({ challenge, type, userId, expiresAt: new Date(Date.now() + CHALLENGE_MS) });

// Deleting it as it is read means each challenge can only be answered once.
const takeChallenge = (id, type) =>
  mongoose.isValidObjectId(id) ? PasskeyChallenge.findOneAndDelete({ _id: id, type, expiresAt: { $gt: new Date() } }) : null;

const view = (p) => ({ id: String(p._id), name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt });

const ADMIN_REFUSAL = "Admin accounts sign in with a password and an authenticator code.";

// GET /auth/passkeys
export const listPasskeys = asyncHandler(async (req, res) => {
  const rows = await Passkey.find({ userId: req.user._id }).sort({ createdAt: -1 }).lean();
  res.json({ passkeys: rows.map(view) });
});

// POST /auth/passkeys/register/options { password }
export const registerOptions = asyncHandler(async (req, res) => {
  const site = siteOf(req);
  if (!site) return res.status(400).json({ message: "Open EpicShow in a browser to set this up." });
  const user = await User.findById(req.user._id).select("+password");
  if (user.role === "admin") return res.status(403).json({ message: ADMIN_REFUSAL });

  // A passkey is lasting access, so a borrowed, unlocked session is not enough to add one.
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password || !(await bcrypt.compare(password, user.password))) {
    return res.status(403).json({ message: "That password is not correct" });
  }

  const existing = await Passkey.find({ userId: user._id }).lean();
  if (existing.length >= MAX_PER_USER) return res.status(409).json({ message: "Remove an old passkey first" });

  const options = await generateRegistrationOptions({
    rpName: "EpicShow",
    rpID: site.rpID,
    userName: user.email,
    userDisplayName: user.name,
    userID: new TextEncoder().encode(String(user._id)),
    attestationType: "none",
    excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const challenge = await saveChallenge(options.challenge, "register", user._id);
  res.json({ options, challengeId: String(challenge._id) });
});

// POST /auth/passkeys/register { challengeId, response }
export const registerVerify = asyncHandler(async (req, res) => {
  const site = siteOf(req);
  const challenge = await takeChallenge(req.body?.challengeId, "register");
  if (!site || !challenge || String(challenge.userId) !== String(req.user._id)) {
    return res.status(400).json({ message: "That took too long. Try again." });
  }

  let result;
  try {
    result = await verifyRegistrationResponse({
      response: req.body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.rpID,
      requireUserVerification: true,
    });
  } catch {
    result = { verified: false };
  }
  if (!result.verified) return res.status(400).json({ message: "This device could not be verified" });

  const { credential } = result.registrationInfo;
  const { device, browser } = parseUserAgent(req.headers["user-agent"]);
  const passkey = await Passkey.create({
    userId: req.user._id,
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey),
    counter: credential.counter,
    transports: req.body.response?.response?.transports || [],
    rpId: site.rpID,
    name: [device, browser].filter(Boolean).join(" · ") || "This device",
  });
  res.status(201).json({ passkey: view(passkey) });
});

// DELETE /auth/passkeys/:id
export const removePasskey = asyncHandler(async (req, res) => {
  const removed = mongoose.isValidObjectId(req.params.id)
    ? await Passkey.findOneAndDelete({ _id: req.params.id, userId: req.user._id })
    : null;
  if (!removed) return res.status(404).json({ message: "Passkey not found" });
  res.json({ ok: true });
});

// POST /auth/passkeys/login/options - no email needed: the device knows which account its passkey is for.
export const loginOptions = asyncHandler(async (req, res) => {
  const site = siteOf(req);
  if (!site) return res.status(400).json({ message: "Open EpicShow in a browser to sign in this way." });
  const options = await generateAuthenticationOptions({ rpID: site.rpID, userVerification: "required" });
  const challenge = await saveChallenge(options.challenge, "login");
  res.json({ options, challengeId: String(challenge._id) });
});

// POST /auth/passkeys/login { challengeId, response, rememberMe }
export const loginVerify = asyncHandler(async (req, res) => {
  const refuse = () => res.status(401).json({ message: "That passkey was not accepted. Sign in with your password." });
  const site = siteOf(req);
  const challenge = await takeChallenge(req.body?.challengeId, "login");
  const credentialId = req.body?.response?.id;
  if (!site || !challenge || typeof credentialId !== "string") return refuse();

  const passkey = await Passkey.findOne({ credentialId });
  const user = passkey && (await User.findById(passkey.userId));
  if (!user) return refuse();

  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: req.body.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.rpID,
      credential: { id: passkey.credentialId, publicKey: new Uint8Array(passkey.publicKey), counter: passkey.counter, transports: passkey.transports },
      requireUserVerification: true,
    });
  } catch {
    result = { verified: false };
  }
  if (!result.verified) return refuse();

  if (user.status === "Suspended" || user.status === "Deactivated") return res.status(403).json({ message: "Your account is suspended" });
  if (user.role === "admin") return res.status(403).json({ message: ADMIN_REFUSAL });

  passkey.counter = result.authenticationInfo.newCounter;
  passkey.lastUsedAt = new Date();
  await passkey.save();
  return startSession(req, res, user, Boolean(req.body.rememberMe));
});
