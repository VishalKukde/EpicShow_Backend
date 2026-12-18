import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import rateLimit from "../../../middleware/rateLimit.middleware.js";
import { can, organizerContext } from "../services/access.js";
import * as c from "../controllers/organizer.controller.js";
import * as sc from "../controllers/scanner.controller.js";
import * as cp from "../controllers/coupon.controller.js";

const router = express.Router();
const MINUTE = 60 * 1000;
const byUser = (req) => String(req.user?._id || req.ip);

// Sensitive endpoints get their own per-user budget.
const applyLimiter = rateLimit({ windowMs: 60 * MINUTE, max: 5, keyBy: byUser });
const scanLimiter = rateLimit({ windowMs: MINUTE, max: 120, keyBy: byUser });
const teamLimiter = rateLimit({ windowMs: 15 * MINUTE, max: 30, keyBy: byUser });
const exportLimiter = rateLimit({ windowMs: 15 * MINUTE, max: 10, keyBy: byUser });

router.use(authMiddleware);

// Open to any signed-in account: applying, and finding out which organizations you belong to.
router.post("/apply", applyLimiter, c.apply);
router.get("/me", c.me);

// Everything below runs inside one organization the caller really belongs to.
router.use(organizerContext);

router.get("/organization", c.getOrganization);
router.put("/organization", can("org.update", { write: true, allowPending: true }), c.updateOrganization);

router.get("/overview", can("analytics.view"), c.overview);
router.get("/analytics", can("analytics.view"), c.analytics);
router.get("/coupons", can("coupon.manage"), cp.listCoupons);
router.post("/coupons", can("coupon.manage", { write: true }), cp.createCoupon);
router.patch("/coupons/:id", can("coupon.manage", { write: true }), cp.updateCoupon);
router.get("/earnings", can("payout.view"), c.earnings);
router.get("/payouts/:id/invoice", can("payout.view"), c.payoutInvoice);

router.get("/movies", can("listing.create"), c.searchMovies);
router.get("/listings", can("booking.view"), c.listListings);
router.post("/listings", can("listing.create", { write: true, allowPending: true }), c.createListing);
router.get("/listings/:id", can("booking.view"), c.getListing);
router.put("/listings/:id", can("listing.update", { write: true, allowPending: true }), c.updateListing);
router.delete("/listings/:id", can("listing.update", { write: true, allowPending: true }), c.deleteDraft);
router.post("/listings/:id/action", can("listing.submit", { write: true, allowPending: true }), c.listingAction);

router.get("/inventory", can("ticket.manage"), c.inventory);

router.get("/bookings", can("booking.view"), c.listBookings);
router.post("/bookings/:id/refund", can("refund.manage", { write: true }), exportLimiter, c.refundOneBooking);
router.get("/bookings/export", can("report.export"), exportLimiter, c.exportBookings);

router.post("/checkin", can("checkin.manage", { write: true }), scanLimiter, c.checkIn);
router.get("/checkin/stats", can("checkin.manage"), c.checkInStats);
router.get("/checkin/entries", can("checkin.manage"), c.checkInEntries);

router.get("/team", can("team.manage"), c.listTeam);
router.post("/team", can("team.manage", { write: true }), teamLimiter, c.addMember);
router.patch("/team/:id", can("team.manage", { write: true }), teamLimiter, c.updateMember);
router.delete("/team/:id", can("team.manage", { write: true }), teamLimiter, c.removeMember);
router.get("/scanner-staff", can("team.manage"), sc.listScannerStaff);
router.post("/scanner-staff", can("team.manage", { write: true }), teamLimiter, sc.addScannerStaff);
router.patch("/scanner-staff/:id", can("team.manage", { write: true }), teamLimiter, sc.updateScannerStaff);
router.delete("/scanner-staff/:id", can("team.manage", { write: true }), teamLimiter, sc.removeScannerStaff);
router.post("/scanner-link/reset", can("team.manage", { write: true }), teamLimiter, sc.resetScanLink);
router.get("/activity", can("team.manage"), c.activity);

export default router;
