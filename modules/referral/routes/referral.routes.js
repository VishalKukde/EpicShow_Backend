import express from "express";
import auth from "../../../middleware/auth.middleware.js";
import { getMyReferrals } from "../controller/referral.controller.js";

const router = express.Router();

router.get("/me", auth, getMyReferrals);

export default router;
