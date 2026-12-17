import express from "express";
import { createSport, deleteSport, getAllSportsForAdmin, getSportById, getSports, getTeamPlayers, updateSport } from "../controllers/sport.controller.js";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";

const router = express.Router();

router.get("/sports/teams", getTeamPlayers);
router.get("/sports", getSports);
router.get("/sports/admin/all", authMiddleware, requireAdmin, getAllSportsForAdmin);
router.get("/sports/:id", getSportById);
router.post("/sports", authMiddleware, requireAdmin, createSport);
router.put("/sports/:id", authMiddleware, requireAdmin, updateSport);
router.delete("/sports/:id", authMiddleware, requireAdmin, deleteSport);

export default router;
