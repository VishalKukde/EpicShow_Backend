import express from "express";
import {
  cancelSportBooking,
  getSportBooking,
  getSportBookings,
  getSportSeatStatus,
} from "../controllers/booking.controller.js";
import authMiddleware from "../../../middleware/auth.middleware.js";

const router = express.Router();

router.get("/sports/booking/:id", authMiddleware, getSportBooking);
router.get("/bookings/sports", authMiddleware, getSportBookings);
router.get("/sports/seats/:matchId", getSportSeatStatus);
// Mounted before the movie router, which owns this path for its own bookings.
router.patch("/cancel/:id", authMiddleware, cancelSportBooking);

export default router;
