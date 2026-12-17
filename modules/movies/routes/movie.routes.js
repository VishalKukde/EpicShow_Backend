import express from "express";
import { createMovie, deleteMovie, getLatestReleases, getMovieById, getMovies, getUpcomingMovies } from "../controllers/movie.controller.js";
import { createReview, getMovieReviews, getReviewForUser } from "../controllers/review.controller.js";
import authMiddleware from "../../../middleware/auth.middleware.js";
import requireAdmin from "../../../middleware/requireAdmin.middleware.js";
import { aiLimiter } from "../../../middleware/rateLimit.middleware.js";
import { getWishlist, toggleWishlist } from "../controllers/wishlist.controller.js";
import { askMovieAi, streamMovieAi } from "../controllers/askAi.controller.js";

const router = express.Router();

router.get("/movies", getMovies);
router.get("/movies/latest", getLatestReleases);
router.get("/movies/upcoming", getUpcomingMovies);
router.get("/movies/reviews", getMovieReviews);
router.get("/reviews/me", authMiddleware, getReviewForUser);
router.get("/movies/:id", getMovieById);
router.post("/movies", authMiddleware, requireAdmin, createMovie);
router.delete("/movies/:id", authMiddleware, requireAdmin, deleteMovie);
router.post("/reviews", authMiddleware, createReview);
router.post("/wishlist", authMiddleware, toggleWishlist);
router.get("/getwishlist", authMiddleware, getWishlist);
router.post("/movies/ask-ai", aiLimiter, askMovieAi);
router.post("/movies/ask-ai/stream", aiLimiter, streamMovieAi);

export default router;
