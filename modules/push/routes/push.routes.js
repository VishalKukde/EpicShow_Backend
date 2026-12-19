import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import { publicKey, subscribe, unsubscribe, status, sendTest } from "../controller/push.controller.js";

const router = express.Router();
router.get("/public-key", publicKey);
router.get("/status", authMiddleware, status);
router.post("/subscribe", authMiddleware, subscribe);
router.delete("/subscribe", authMiddleware, unsubscribe);
router.post("/test", authMiddleware, sendTest);

export default router;
