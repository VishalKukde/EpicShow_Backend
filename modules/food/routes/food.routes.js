import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import { getMenu, getMyOrder, listMyOrders, priceFood } from "../controllers/food.controller.js";

const router = express.Router();

router.get("/menu/:theatreId", authMiddleware, getMenu);
router.post("/price", authMiddleware, priceFood);
router.get("/orders", authMiddleware, listMyOrders);
router.get("/orders/:orderId", authMiddleware, getMyOrder);

export default router;
