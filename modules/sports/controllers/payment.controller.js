import mongoose from "mongoose";
import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import User from "../../user/model/User.js";
import RewardTransaction from "../../wallet/model/RewardTransaction.js";
import { WalletTransaction } from "../../wallet/model/WalletTransaction.js";
import { razorpay } from "../../../config/razorpay.js";
import {
  markCollectedCouponUsed,
  resolveCouponApplication,
} from "../../offers/service/offers.service.js";
import Sport from "../models/Sport.js";
import { recordPaymentOrder } from "../../../utils/paymentOrder.js";
import { emitAppEvent } from "../../../utils/appEvents.js";
import {
  createBookedSeatsForBooking,
  finalizeSeatLocksAfterBooking,
} from "../../movies/services/booking-finalization.service.js";
import { releaseSeatLocks } from "../../movies/services/seat-lock.service.js";
import {
  applyBookingPerks,
  assertOrderRecorded,
  completeCapturedPayment,
  createHttpError,
  fetchPaymentDetails,
} from "../services/booking-payment.service.js";
import {
  assertSportSeatsNotSold,
  bookingShowId,
  getLockedSportSeatIds,
  holdSportSeats,
  normalizeSportSeatIds,
  priceSportSeats,
  sportShowId,
} from "../services/sport-seats.service.js";

import {
  assertTicketLimitForMembership,
  getRewardEarnRateForMembership,
} from "../../subscription/service/pro-perks.service.js";

const MIN_REWARD_POINTS_TO_ELIGIBLE = 150;
const REWARD_REDEEM_POINTS = 100;
const REWARD_REDEEM_DISCOUNT = 100;

const loadBookableMatch = async (matchId, session = null) => {
  const sport = mongoose.isValidObjectId(matchId)
    ? await Sport.findById(matchId).session(session)
    : null;
  if (!sport) throw createHttpError("Sport match not found", 404);
  if (sport.hidden) throw createHttpError("This match isn't open for booking.", 403);

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  if (sport.date < today) {
    throw createHttpError("This match has already been played. Booking is closed.", 400);
  }

  return sport;
};

const matchShowId = (sport) =>
  sportShowId({
    matchId: String(sport._id),
    venueId: sport.venueId,
    date: sport.date,
    time: sport.time,
  });

const assertSeatsNotHeldByOthers = async ({ showId, seatIds, userId }) => {
  const locked = await getLockedSportSeatIds({ showId, seatIds, userId });
  if (locked.length) throw createHttpError("Seat already locked or booked", 409);
};

// Records the seats; the unique (showId, seatId) index stops a second buyer.
const reserveBookingSeats = async ({ booking, paymentId, session }) => {
  const showId = bookingShowId(booking);
  await assertSportSeatsNotSold({
    showId,
    matchId: booking.matchId,
    seatIds: booking.seatIds,
    session,
  });
  await createBookedSeatsForBooking({
    booking: {
      _id: booking._id,
      userId: booking.userId,
      showId,
      itemId: booking.matchId,
      cinemaId: booking.venue.id,
      date: booking.schedule.date,
      slot: booking.schedule.time,
      seatIds: booking.seatIds,
    },
    paymentId,
    showType: "sport",
    session,
  });
  return showId;
};

const clearSeatLocks = async (showId, booking) => {
  try {
    await finalizeSeatLocksAfterBooking({
      showId,
      seatIds: booking.seatIds,
      bookingId: booking._id,
      userId: booking.userId,
    });
  } catch (error) {
    console.error("Post-sport booking seat cleanup failed:", error);
  }
};

export const preparePayment = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { itemId, movieId, seatIds, coupon, redeemReward = false } = req.body;

    const resolvedItemId = itemId || movieId;
    const normalizedSeatIds = normalizeSportSeatIds(seatIds);

    if (!userId) {
      return res.status(400).json({ message: "Missing user id" });
    }

    if (!resolvedItemId || !normalizedSeatIds.length) {
      return res.status(400).json({ message: "Missing booking details" });
    }

    await assertTicketLimitForMembership(normalizedSeatIds, req.user?.membership);

    if (coupon && redeemReward) {
      return res
        .status(400)
        .json({ message: "Coupon and reward redemption cannot be applied together" });
    }

    const sport = await loadBookableMatch(resolvedItemId);
    let total = priceSportSeats(sport, normalizedSeatIds);

    const showId = matchShowId(sport);
    await assertSportSeatsNotSold({ showId, matchId: String(sport._id), seatIds: normalizedSeatIds });
    await assertSeatsNotHeldByOthers({ showId, seatIds: normalizedSeatIds, userId });

    let couponApplication = null;

    if (coupon) {
      couponApplication = await resolveCouponApplication({
        userId,
        couponInput: coupon,
        amount: total,
        bookingType: "sport",
      });
      total -= couponApplication.discountAmount;
    }

    let rewardDiscount = 0;
    let rewardPointsToRedeem = 0;

    if (redeemReward) {
      const user = await User.findById(userId).select("rewardPoints");
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      if (user.rewardPoints < MIN_REWARD_POINTS_TO_ELIGIBLE) {
        return res
          .status(400)
          .json({ message: "At least 150 reward points are required to redeem" });
      }

      if (user.rewardPoints < REWARD_REDEEM_POINTS) {
        return res.status(400).json({ message: "Insufficient reward points" });
      }

      rewardDiscount = REWARD_REDEEM_DISCOUNT;
      rewardPointsToRedeem = REWARD_REDEEM_POINTS;
      total -= rewardDiscount;
    }

    if (total < 0) {
      total = 0;
    }

    res.json({
      finalAmount: total,
      verifiedSeats: normalizedSeatIds,
      rewardDiscount,
      rewardPointsToRedeem,
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({
      message: err.statusCode ? err.message : "Payment validation failed",
    });
  }
};

export const createOrder = async (req, res) => {
  const session = await mongoose.startSession();
  let heldSeats = null;

  try {
    session.startTransaction();

    const userId = req.user?.id;
    const { itemId, movieId, seatIds, coupon, redeemReward = false } = req.body;

    const resolvedItemId = itemId || movieId;
    const normalizedSeatIds = normalizeSportSeatIds(seatIds);

    if (!resolvedItemId || !normalizedSeatIds.length || !userId) {
      throw createHttpError("Missing required fields", 400);
    }

    await assertTicketLimitForMembership(normalizedSeatIds, req.user?.membership);

    if (coupon && redeemReward) {
      throw createHttpError("Coupon and reward redemption cannot be applied together", 400);
    }

    // Price, teams, schedule and venue come from the stored match, never the client.
    const sport = await loadBookableMatch(resolvedItemId, session);
    let total = priceSportSeats(sport, normalizedSeatIds);
    let couponApplication = null;

    if (coupon) {
      couponApplication = await resolveCouponApplication({
        userId,
        couponInput: coupon,
        amount: total,
        bookingType: "sport",
        session,
      });
      total -= couponApplication.discountAmount;
    }

    let rewardDiscount = 0;
    let rewardPointsToRedeem = 0;

    if (redeemReward) {
      const rewardUser = await User.findById(userId)
        .select("rewardPoints")
        .session(session);

      if (!rewardUser) {
        throw createHttpError("User not found", 404);
      }

      if (rewardUser.rewardPoints < MIN_REWARD_POINTS_TO_ELIGIBLE) {
        throw createHttpError("At least 150 reward points are required to redeem", 400);
      }

      rewardPointsToRedeem = REWARD_REDEEM_POINTS;
      rewardDiscount = REWARD_REDEEM_DISCOUNT;
      total -= rewardDiscount;

      if (rewardUser.rewardPoints < rewardPointsToRedeem) {
        throw createHttpError("Insufficient reward points", 400);
      }
    }

    total = Math.max(Number(total.toFixed(2)), 0);

    const showId = matchShowId(sport);
    await assertSportSeatsNotSold({
      showId,
      matchId: String(sport._id),
      seatIds: normalizedSeatIds,
      session,
    });
    await holdSportSeats({
      showId,
      seatIds: normalizedSeatIds,
      userId,
      membership: req.user?.membership,
    });
    heldSeats = { showId, seatIds: normalizedSeatIds, userId };

    const [createdBooking] = await Booking.create(
      [
        {
          userId,
          matchId: String(sport._id),
          sportType: sport.genres?.[0] || sport.sportType || "Sport",
          league: sport.league,
          matchNo: sport.matchNo,
          teams: {
            teamA: sport.teamA,
            teamB: sport.teamB,
            label: `${sport.teamA} vs ${sport.teamB}`,
          },
          schedule: {
            date: sport.date,
            time: sport.time,
          },
          venue: {
            id: sport.venueId,
            name: sport.venue,
            city: sport.city,
          },
          seatIds: normalizedSeatIds,
          amount: total,
          currency: "INR",
          coupon: couponApplication ? couponApplication.code : null,
          couponId: couponApplication ? couponApplication.couponId : null,
          userCouponId: couponApplication ? couponApplication.userCouponId : null,
          couponDiscount: couponApplication ? couponApplication.discountAmount : 0,
          rewardPointsRedeemed: rewardPointsToRedeem,
          rewardDiscount,
        },
      ],
      { session }
    );

    const amountPaise = Math.round(total * 100);
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: createdBooking._id.toString(),
    });

    await recordPaymentOrder({
      orderId: order.id,
      userId,
      purpose: "sport",
      refId: createdBooking._id,
      amountPaise,
    });

    await Booking.findByIdAndUpdate(
      createdBooking._id,
      { $set: { razorpayOrderId: order.id } },
      { session }
    );

    await session.commitTransaction();

    res.json({
      bookingId: createdBooking._id,
      razorpayOrderId: order.id,
      amount: total,
      currency: "INR",
      rewardDiscount,
      rewardPointsRedeemed: rewardPointsToRedeem,
    });
  } catch (err) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }
    if (heldSeats) {
      await releaseSeatLocks(heldSeats).catch((error) => console.error(error));
    }
    console.error(err);
    res.status(err.statusCode || 500).json({
      message: err.statusCode ? err.message : "Order creation failed",
    });
  } finally {
    session.endSession();
  }
};

export const verifyPayment = async (req, res) => {
  try {
    const userId = req.user?.id;
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      bookingId,
    } = req.body;

    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ message: "Missing booking details" });
    }

    const existing = await Booking.findOne({ _id: bookingId, userId });
    if (!existing) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (existing.status === "paid" && existing.paymentId === razorpay_payment_id) {
      return res.json({ success: true, message: "Already verified" });
    }

    let paidBooking = null;
    let showId = null;

    const result = await completeCapturedPayment({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
      userId,
      purpose: "sport",
      bookingId,
      complete: async (session) => {
        const booking = await Booking.findOne({ _id: bookingId, userId }).session(session);
        if (!booking || booking.status !== "pending") {
          throw createHttpError("Booking is not payable", 400);
        }

        const details = await fetchPaymentDetails(razorpay_payment_id);

        booking.status = "paid";
        booking.paymentId = razorpay_payment_id;
        showId = await reserveBookingSeats({
          booking,
          paymentId: razorpay_payment_id,
          session,
        });
        await booking.save({ session });

        const payment = new Payment({
          bookingId: booking._id,
          orderId: razorpay_order_id,
          paymentId: razorpay_payment_id,
          signature: razorpay_signature,
          method: details.method,
          amount: booking.amount,
          currency: details.currency,
          status: "success",
        });
        await payment.save({ session });

        const earnedPoints = await applyBookingPerks(booking, session);
        paidBooking = booking;
        return { success: true, earnedPoints };
      },
      failBooking: async (session) => {
        await Booking.updateOne(
          { _id: bookingId, userId, status: "pending" },
          { $set: { status: "failed" } },
          { session }
        );
      },
    });

    emitAppEvent("booking:confirmed", {
      userId: String(userId),
      bookingId: String(bookingId),
      category: "sport",
    });
    await clearSeatLocks(showId, paidBooking);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({
      message: err.statusCode ? err.message : "Payment verification failed",
    });
  }
};

// POST /sports/payment/fail
export const markPaymentFailed = async (req, res) => {
  try {
    const { bookingId } = req.body;

    const booking = await Booking.findOneAndUpdate(
      { _id: bookingId, userId: req.user.id, status: "pending" },
      { $set: { status: "failed" } },
      { new: true }
    );

    if (booking) {
      await releaseSeatLocks({
        showId: bookingShowId(booking),
        seatIds: booking.seatIds,
        userId: req.user.id,
      }).catch((error) => console.error(error));
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ message: "Failed to update payment status" });
  }
};

export const payWithWallet = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = req.user?.id;
    const { bookingId } = req.body;

    if (!userId || !bookingId) {
      await session.abortTransaction();
      return res.status(400).json({ message: "Missing booking details" });
    }

    const booking = await Booking.findOne({
      _id: bookingId,
      userId,
    }).session(session);

    if (!booking) {
      await session.abortTransaction();
      return res.status(404).json({ message: "Booking not found" });
    }

    if (booking.status === "paid") {
      const existingPayment = await Payment.findOne({ bookingId: booking._id }).session(
        session
      );
      await session.commitTransaction();
      session.endSession();
      return res.json({
        success: true,
        bookingId: booking._id,
        alreadyPaid: true,
        paymentId: existingPayment?.paymentId || null,
        earnedPoints: 0,
      });
    }

    if (booking.status !== "pending") {
      await session.abortTransaction();
      return res.status(400).json({ message: "Booking is not payable" });
    }

    const amount = Number((booking.amount ?? 0).toFixed(2));

    await assertOrderRecorded({ bookingId: booking._id, userId, purpose: "sport", session });
    await assertSeatsNotHeldByOthers({
      showId: bookingShowId(booking),
      seatIds: booking.seatIds,
      userId,
    });

    const user = await User.findById(userId).session(session);
    if (!user) {
      await session.abortTransaction();
      return res.status(404).json({ message: "User not found" });
    }

    const balanceBefore = Number((user.walletBalance ?? 0).toFixed(2));
    if (amount > balanceBefore) {
      await session.abortTransaction();
      return res.status(400).json({ message: "Insufficient wallet balance" });
    }

    const balanceAfter = Number((balanceBefore - amount).toFixed(2));

    if (amount > 0) {
      const updatedUser = await User.findOneAndUpdate(
        { _id: userId, walletBalance: { $gte: amount } },
        { $inc: { walletBalance: -amount } },
        { new: true, session }
      );

      if (!updatedUser) {
        await session.abortTransaction();
        return res.status(409).json({ message: "Unable to deduct wallet balance" });
      }
    }

    const paymentId = `${booking._id}_${Date.now()}`;
    booking.status = "paid";
    booking.paymentId = paymentId;
    const showId = await reserveBookingSeats({ booking, paymentId, session });
    await booking.save({ session });

    const payment = new Payment({
      bookingId: booking._id,
      orderId: `wallet_order_${booking._id}`,
      paymentId,
      signature: "wallet",
      method: "wallet",
      amount,
      currency: "INR",
      status: "success",
    });

    await payment.save({ session });

    if (booking.userCouponId) {
      await markCollectedCouponUsed({
        userId,
        couponId: booking.userCouponId,
        bookingId: booking._id,
        session,
      });
    }

    if (booking.rewardPointsRedeemed > 0) {
      const rewardUser = await User.findOneAndUpdate(
        {
          _id: userId,
          rewardPoints: { $gte: booking.rewardPointsRedeemed },
        },
        { $inc: { rewardPoints: -booking.rewardPointsRedeemed } },
        { new: true, session }
      );

      if (!rewardUser) {
        await session.abortTransaction();
        return res
          .status(409)
          .json({ message: "Insufficient reward points at time of deduction" });
      }

      await RewardTransaction.create(
        [
          {
            user: userId,
            type: "redeem",
            points: booking.rewardPointsRedeemed,
            balanceBefore: Number(
              (rewardUser.rewardPoints + booking.rewardPointsRedeemed).toFixed(2)
            ),
            balanceAfter: Number(rewardUser.rewardPoints.toFixed(2)),
            bookingId: booking._id,
          },
        ],
        { session }
      );
    }

    const canEarnReward =
      Number(booking.rewardPointsRedeemed || 0) === 0 &&
      Number(booking.amount || 0) > 0;
    const rewardEarnRate = await getRewardEarnRateForMembership(
      null,
      user.membership
    );
    const earnedPoints = canEarnReward
      ? Number((amount * rewardEarnRate).toFixed(2))
      : 0;

    if (earnedPoints > 0) {
      const rewardUser = await User.findByIdAndUpdate(
        userId,
        { $inc: { rewardPoints: earnedPoints } },
        { new: true, session }
      );

      if (!rewardUser) {
        await session.abortTransaction();
        return res.status(404).json({ message: "User not found for reward credit" });
      }

      await RewardTransaction.create(
        [
          {
            user: userId,
            type: "earn",
            points: earnedPoints,
            balanceBefore: Number((rewardUser.rewardPoints - earnedPoints).toFixed(2)),
            balanceAfter: Number(rewardUser.rewardPoints.toFixed(2)),
            bookingId: booking._id,
          },
        ],
        { session }
      );
    }

    if (amount > 0) {
      await WalletTransaction.create(
        [
          {
            user: userId,
            type: "debit",
            source: "booking_payment",
            amount,
            balanceBefore,
            balanceAfter,
            status: "success",
            note: `Sport booking payment (${booking._id})`,
            booking: booking._id,
            payment: payment._id,
          },
        ],
        { session }
      );
    }

    await session.commitTransaction();
    session.endSession();
    emitAppEvent("booking:confirmed", {
      userId: String(userId),
      bookingId: String(booking._id),
      category: "sport",
    });
    await clearSeatLocks(showId, booking);

    return res.json({
      success: true,
      bookingId: booking._id,
      paymentId,
      walletBalance: balanceAfter,
      earnedPoints,
    });
  } catch (err) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }
    session.endSession();
    console.error(err);
    return res.status(err.statusCode || 500).json({
      message: err.statusCode ? err.message : "Wallet payment failed",
    });
  }
};
