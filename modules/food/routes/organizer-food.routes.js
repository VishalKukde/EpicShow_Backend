import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import { can, organizerContext } from "../../organizer/services/access.js";
import * as c from "../controllers/organizer-food.controller.js";

// Mounted at /organizer/food, ahead of the main organizer router.
const router = express.Router();

router.use(authMiddleware);
router.use(organizerContext);

router.get("/theatres", can("food.view"), c.listTheatres);
router.get("/summary", can("food.view"), c.summary);

router.get("/orders", can("food.view"), c.listOrders);
router.get("/orders/export", can("food.report"), c.exportOrders);
router.get("/orders/:id", can("food.view"), c.getOrder);
router.patch("/orders/:id/status", can("food.fulfil", { write: true }), c.updateOrderStatus);

router.get("/items", can("food.view"), c.listItems);
router.get("/templates", can("food.manage"), c.listTemplates);
router.post("/items", can("food.manage", { write: true }), c.createItem);
router.post("/items/from-templates", can("food.manage", { write: true }), c.addFromTemplates);
router.patch("/items-stock", can("food.manage", { write: true }), c.bulkUpdateStock);
router.patch("/items/:id", can("food.manage", { write: true }), c.updateItem);
router.delete("/items/:id", can("food.manage", { write: true }), c.deleteItem);
router.patch("/items/:id/stock", can("food.manage", { write: true }), c.updateStock);

export default router;
