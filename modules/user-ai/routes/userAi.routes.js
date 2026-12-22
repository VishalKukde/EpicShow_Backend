import express from "express";
import {
  handleCancelPreview,
  handleChatStream,
  handleHealthCheck,
  optionalAuth,
} from "../controllers/userAi.controller.js";
import authMiddleware from "../../../middleware/auth.middleware.js";
import { aiLimiter } from "../../../middleware/rateLimit.middleware.js";

const router = express.Router();

// SSE Chat streaming endpoint (supports both guest and authenticated users)
router.post("/chat/stream", aiLimiter, optionalAuth, handleChatStream);

router.get("/bookings/:id/cancel-preview", authMiddleware, handleCancelPreview);

// Health check endpoint
router.get("/health", handleHealthCheck);

export default router;
