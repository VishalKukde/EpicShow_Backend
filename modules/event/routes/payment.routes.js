import express from "express";
import {
  createOrder,
  markPaymentFailed,
  payWithWallet,
  preparePayment,
  verifyPayment,
} from "../controllers/payment.controller.js";
import requireSectionEnabled from "../../sections/middleware/requireSectionEnabled.js";
import authMiddleware from "../../../middleware/auth.middleware.js";

const router = express.Router();
const open = requireSectionEnabled("events");

router.post("/events/payment/prepare", authMiddleware, open, preparePayment);
router.post("/events/payment/create-order", authMiddleware, open, createOrder);
router.post("/events/payment/verify", authMiddleware, verifyPayment);
router.post("/events/payment/wallet-pay", authMiddleware, open, payWithWallet);
router.post("/events/payment/fail", authMiddleware, markPaymentFailed);

export default router;
