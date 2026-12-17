import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import rateLimit from "../../../middleware/rateLimit.middleware.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import {
  createShareOrder,
  createSplit,
  getBookingSplit,
  getShare,
  payShareWithWallet,
  verifyShareOrder,
} from "../controller/split.controller.js";

const router = express.Router();

// The session cookie can be sent cross-site, so anything that moves money or
// sends mail also needs the Authorization header, which a foreign form cannot set.
const requireBearer = (req, res, next) =>
  req.headers.authorization?.startsWith("Bearer ")
    ? next()
    : res.status(401).json({ message: "Not authenticated" });

const byUser = (req) => String(req.user.id);
const inviteLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, keyBy: byUser });
const payLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, keyBy: byUser });
const write = [requireBearer, authMiddleware];

router.get("/splits/booking/:bookingId", authMiddleware, asyncHandler(getBookingSplit));
router.post("/splits/booking/:bookingId", write, inviteLimiter, asyncHandler(createSplit));
router.get("/splits/pay/:token", authMiddleware, asyncHandler(getShare));
router.post("/splits/pay/:token/wallet", write, payLimiter, asyncHandler(payShareWithWallet));
router.post("/splits/pay/:token/order", write, payLimiter, asyncHandler(createShareOrder));
// Not rate limited: the money is already taken when this is called.
router.post("/splits/pay/:token/verify", write, asyncHandler(verifyShareOrder));

export default router;
