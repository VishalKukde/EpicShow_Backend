import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";
import * as a from "../controllers/admin-marketplace.controller.js";

const router = express.Router();

// Admin only, enforced here and not by hiding the screens.
router.use(authMiddleware, requireAdmin);

router.get("/overview", a.overview);
router.get("/counts", a.counts);

router.get("/listings", a.listListings);
router.get("/listings/:id", a.getListing);
router.post("/listings/:id/review", a.reviewListing);

router.get("/organizers", a.listOrganizers);
router.get("/organizers/:id", a.getOrganizer);
router.post("/organizers/:id/verify", a.verifyOrganizer);
router.post("/organizers/:id/status", a.setOrganizerStatus);
router.patch("/organizers/:id/settings", a.updateOrganizerSettings);

router.get("/settings", a.getSettings);
router.patch("/settings", a.updateSettings);

router.get("/payouts", a.listPayouts);
router.post("/listings/:id/refund-all", a.retryListingRefunds);
router.post("/payouts/generate", a.generatePayout);
router.post("/payouts/run-auto", a.runAutoNow);
router.get("/payouts/:id/invoice", a.payoutInvoice);
router.post("/payouts/:id/status", a.setPayoutStatus);

router.get("/audit-logs", a.listAuditLogs);

export default router;
