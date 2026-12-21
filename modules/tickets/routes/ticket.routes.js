import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";
import { getTicketQr, getUpcomingTickets, verifyTicket } from "../controllers/ticket.controller.js";
import { createPass, listPasses, revokePass, viewPass } from "../controllers/pass.controller.js";
import rateLimit from "../../../middleware/rateLimit.middleware.js";

const router = express.Router();

router.get("/upcoming", authMiddleware, getUpcomingTickets);
router.get("/qr/:bookingId", authMiddleware, getTicketQr);
router.get("/passes/:bookingId", authMiddleware, listPasses);
router.post("/passes", authMiddleware, createPass);
router.delete("/passes/:passId", authMiddleware, revokePass);
router.get("/pass/:token", rateLimit({ windowMs: 60 * 1000, max: 30 }), viewPass);
router.get("/verify/:token", authMiddleware, requireAdmin, verifyTicket);

export default router;
