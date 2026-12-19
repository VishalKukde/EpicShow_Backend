import express from "express";
import rateLimit from "../../../middleware/rateLimit.middleware.js";
import { can } from "../services/access.js";
import * as c from "../controllers/organizer.controller.js";
import * as s from "../controllers/scanner.controller.js";

const router = express.Router();
const MINUTE = 60 * 1000;

router.post("/login", rateLimit({ windowMs: 15 * MINUTE, max: 30 }), s.login);

router.use(s.scannerAuth);
router.get("/me", s.me);
router.post("/checkin", can("checkin.manage", { write: true }), rateLimit({ windowMs: MINUTE, max: 90, keyBy: (req) => String(req.scanner._id) }), c.checkIn);
router.post("/checkin/batch", can("checkin.manage", { write: true }), rateLimit({ windowMs: MINUTE, max: 20, keyBy: (req) => String(req.scanner._id) }), c.checkInBatch);
router.get("/offline-pack", can("checkin.manage"), rateLimit({ windowMs: MINUTE, max: 12, keyBy: (req) => String(req.scanner._id) }), c.offlinePack);
router.get("/stats", can("checkin.manage"), c.checkInStats);
router.get("/entries", can("checkin.manage"), c.checkInEntries);

export default router;
