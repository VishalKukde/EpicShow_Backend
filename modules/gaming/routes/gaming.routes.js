import express from "express";
import {
  createGaming,
  deleteGaming,
  getGaming,
  getGamingById,
  updateGaming,
} from "../controllers/gaming.controller.js";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";

const router = express.Router();

router.get("/gaming", getGaming);
router.get("/gaming/:id", getGamingById);
router.post("/gaming", authMiddleware, requireAdmin, createGaming);
router.put("/gaming/:id", authMiddleware, requireAdmin, updateGaming);
router.delete("/gaming/:id", authMiddleware, requireAdmin, deleteGaming);

export default router;
