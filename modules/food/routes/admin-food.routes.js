import express from "express";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";
import * as c from "../controllers/admin-food.controller.js";

// Mounted at /admin/food, ahead of the main admin router.
const router = express.Router();

router.use(authMiddleware, requireAdmin);

router.get("/orders", c.listOrders);
router.get("/orders/export", c.exportOrders);
router.get("/orders/:id", c.getOrder);
router.patch("/orders/:id", c.overrideOrder);
router.get("/reports", c.reports);
router.get("/items", c.listItems);
router.post("/items", c.createItem);
router.patch("/items/:id", c.updateItem);
router.patch("/items/:id/disable", c.disableItem);
router.get("/templates", c.listTemplates);
router.post("/templates", c.createTemplate);
router.patch("/templates/:id", c.updateTemplate);
router.delete("/templates/:id", c.deleteTemplate);
router.get("/theatres", c.listTheatres);
router.patch("/theatres/:cinemaId", c.updateTheatre);
router.get("/settings", c.getSettings);
router.put("/settings", c.updateSettings);

export default router;
