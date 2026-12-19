import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";
import { getTicketQr, getUpcomingTickets, verifyTicket } from "../controllers/ticket.controller.js";

const router = express.Router();

router.get("/upcoming", authMiddleware, getUpcomingTickets);
router.get("/qr/:bookingId", authMiddleware, getTicketQr);
router.get("/verify/:token", authMiddleware, requireAdmin, verifyTicket);

export default router;
