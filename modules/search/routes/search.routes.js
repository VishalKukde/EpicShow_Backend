import express from "express";
import rateLimit from "../../../middleware/rateLimit.middleware.js";
import { getSearchCities, searchCatalog } from "../controllers/search.controller.js";

const router = express.Router();

// Public, and typed into as the user goes: generous, but bounded per caller.
const searchLimiter = rateLimit({ windowMs: 60 * 1000, max: 90 });

router.get("/search", searchLimiter, searchCatalog);
router.get("/search/cities", searchLimiter, getSearchCities);

export default router;
