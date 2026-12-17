import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import {
  getAlertStatus,
  subscribeAlert,
  unsubscribeAlert,
} from "../controllers/alert.controller.js";

const router = express.Router();

router.get("/alerts", authMiddleware, getAlertStatus);
router.post("/alerts", authMiddleware, subscribeAlert);
router.delete("/alerts", authMiddleware, unsubscribeAlert);

export default router;
