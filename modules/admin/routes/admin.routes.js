import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import {
  getAdminPlatformSettings,
  updateAdminPlatformSettings,
} from "../../platform/controller/platform.controller.js";
import { getCustomerSegments } from "../controllers/segments.controller.js";
import {
  getAdminBookings,
  getAdminAnalytics,
  getAdminDashboard,
  getAdminOrders,
  getAdminUsers,
  refundAdminOrder,
  updateUserStatus,
} from "../controllers/dashboard.controller.js";
import {
  allocateCouponToUsers,
  createAdminCoupon,
  deleteAdminCoupon,
  getAdminCoupons,
  getCouponAllocations,
  getUsersForAllocation,
  updateAdminCoupon,
} from "../controllers/coupon.controller.js";
import {
  broadcastNotification,
  getBroadcastCampaigns,
} from "../../notifications/controller/notification.controller.js";
import {
  getAdminSections,
  updateSection,
} from "../../sections/controller/section.controller.js";

import { getVenueLayouts, updateVenueLayout } from "../controllers/venue.controller.js";

const router = express.Router();

router.get("/dashboard", authMiddleware, getAdminDashboard);
router.get("/dashboard/analytics", authMiddleware, getAdminAnalytics);
router.get("/bookings/:type", authMiddleware, getAdminBookings);
router.get("/orders", authMiddleware, getAdminOrders);
router.get("/users", authMiddleware, getAdminUsers);
router.patch("/users/status", authMiddleware, updateUserStatus);
router.patch("/users/:userId/status", authMiddleware, updateUserStatus);
router.patch("/orders/:id/refund", authMiddleware, refundAdminOrder);

// Cinema seat layouts
router.get("/venues/layouts", authMiddleware, getVenueLayouts);
router.put("/venues/layouts/:cinemaId", authMiddleware, updateVenueLayout);

// Admin Coupon Management
router.get("/coupons", authMiddleware, getAdminCoupons);
router.post("/coupons", authMiddleware, createAdminCoupon);
router.patch("/coupons/:id", authMiddleware, updateAdminCoupon);
router.delete("/coupons/:id", authMiddleware, deleteAdminCoupon);
router.get("/coupons/:id/allocations", authMiddleware, getCouponAllocations);
router.post("/coupons/:id/allocate", authMiddleware, allocateCouponToUsers);
router.get("/coupons-users", authMiddleware, getUsersForAllocation);

// Admin Broadcast Notification
router.get("/notifications/broadcasts", authMiddleware, getBroadcastCampaigns);
router.post("/notifications/broadcast", authMiddleware, broadcastNotification);

// Section availability — admin can switch booking on/off per section
router.get("/sections", authMiddleware, getAdminSections);
router.get("/customer-segments", authMiddleware, getCustomerSegments);
router.get("/platform-settings", authMiddleware, getAdminPlatformSettings);
router.patch("/platform-settings", authMiddleware, updateAdminPlatformSettings);
router.patch("/sections/:key", authMiddleware, updateSection);

export default router;
