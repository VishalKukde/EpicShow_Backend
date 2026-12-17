import express from "express";
import { getEventById, getEvents } from "../controllers/event.controller.js";
import {
  createAdminEvent,
  deleteAdminEvent,
  listAdminEvents,
  updateAdminEvent,
} from "../controllers/admin-event.controller.js";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";

const router = express.Router();
const admin = [authMiddleware, requireAdmin];

router.get("/events", getEvents);
router.get("/events/:id", getEventById);

router.get("/admin/events", admin, listAdminEvents);
router.post("/admin/events", admin, createAdminEvent);
router.put("/admin/events/:id", admin, updateAdminEvent);
router.delete("/admin/events/:id", admin, deleteAdminEvent);

export default router;
