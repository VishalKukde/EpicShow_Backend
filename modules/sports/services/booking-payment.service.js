// Payment completion and cancellation rules shared by sports, events and gaming.
import mongoose from "mongoose";
import { razorpay } from "../../../config/razorpay.js";
import PaymentOrder from "../../../models/PaymentOrder.js";
import { consumePaymentOrder } from "../../../utils/paymentOrder.js";
import { emitAppEvent } from "../../../utils/appEvents.js";
import BookedSeat from "../../movies/models/BookedSeat.js";
import CheckIn from "../../organizer/models/CheckIn.js";
import Payment from "../../movies/models/Payment.js";
import User from "../../user/model/User.js";
import RewardTransaction from "../../wallet/model/RewardTransaction.js";
import { creditRefundToWallet } from "../../wallet/service/wallet-refund.service.js";
import { markCollectedCouponUsed } from "../../offers/service/offers.service.js";
import { getRewardEarnRateForMembership } from "../../subscription/service/pro-perks.service.js";

export const createHttpError = (message, statusCode) =>
  Object.assign(new Error(message), { statusCode });

export const fetchPaymentDetails = async (paymentId) => {
  try {
    return await razorpay.payments.fetch(paymentId);
  } catch (error) {
    console.error("Unable to fetch Razorpay payment details:", error);
    return { method: undefined, currency: "INR" };
  }
};

/**
 * Show start as an instant. Dates are "YYYY-MM-DD" and slots "07:30 PM", both IST.
 * Returns null when either cannot be parsed.
 */
export const showStartsAtIST = (date, slot) => {
  const match = String(slot || "").trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!match) return null;

  let hours = Number(match[1]);
  const meridiem = match[3]?.toUpperCase();
  if (meridiem === "PM" && hours < 12) hours += 12;
  if (meridiem === "AM" && hours === 12) hours = 0;

  const value = new Date(
    `${date}T${String(hours).padStart(2, "0")}:${match[2]}:00+05:30`
  );
  return Number.isNaN(value.getTime()) ? null : value;
};

/** Wallet payment is only allowed for a booking priced by this category's create-order. */
export const assertOrderRecorded = async ({ bookingId, userId, purpose, session }) => {
  const exists = await PaymentOrder.exists({
    refId: String(bookingId),
    userId: String(userId),
    purpose,
  }).session(session);

  if (!exists) {
    throw createHttpError("This booking has expired. Please book again.", 400);
  }
};

const creditCapturedPaymentToWallet = async ({
  orderId,
  paymentId,
  signature,
  userId,
  purpose,
  bookingId,
  failBooking,
}) => {
  const details = await fetchPaymentDetails(paymentId);
  const session = await mongoose.startSession();
  let amount = 0;

  try {
    await session.withTransaction(async () => {
      const order = await consumePaymentOrder({
        orderId,
        paymentId,
        signature,
        userId,
        purpose,
        refId: bookingId,
        session,
      });
      amount = Number((order.amountPaise / 100).toFixed(2));

      const paymentMeta = (await failBooking(session)) || {};

      const payment = await Payment.findOneAndUpdate(
        { paymentId },
        {
          $set: {
            ...paymentMeta,
            bookingId,
            orderId,
            signature,
            method: details.method || "razorpay",
            amount,
            currency: details.currency || "INR",
            status: "refunded",
          },
        },
        { upsert: true, new: true, session }
      );

      await creditRefundToWallet({
        userId,
        amount,
        note: `Booking could not be completed (${bookingId})`,
        bookingId,
        paymentRecordId: payment._id,
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  emitAppEvent("wallet:refunded", {
    userId: String(userId),
    amount,
    bookingId: String(bookingId),
  });
  return amount;
};

/**
 * Consume the recorded order and complete the booking in one transaction.
 * If the signature and order are genuine but the booking cannot be completed,
 * the captured amount is credited to the user's wallet instead.
 *
 * `complete(session)` performs the booking and returns the response payload.
 * `failBooking(session)` marks a still-pending booking failed and may return
 * extra Payment fields.
 */
export const completeCapturedPayment = async ({
  orderId,
  paymentId,
  signature,
  userId,
  purpose,
  bookingId,
  complete,
  failBooking,
}) => {
  const session = await mongoose.startSession();
  let orderMatched = false;
  let result;

  try {
    await session.withTransaction(async () => {
      orderMatched = false;
      await consumePaymentOrder({
        orderId,
        paymentId,
        signature,
        userId,
        purpose,
        refId: bookingId,
        session,
      });
      orderMatched = true;
      result = await complete(session);
    });
    return result;
  } catch (error) {
    if (!orderMatched) throw error;

    let amount;
    try {
      amount = await creditCapturedPaymentToWallet({
        orderId,
        paymentId,
        signature,
        userId,
        purpose,
        bookingId,
        failBooking,
      });
    } catch (creditError) {
      console.error("Wallet credit for an uncompleted booking failed:", creditError);
      throw error;
    }

    console.error("Booking not completed, amount credited to wallet:", error);
    const reason = error.statusCode ? error.message : "We could not complete this booking";
    throw createHttpError(`${reason}. ₹${amount.toFixed(2)} has been added to your wallet.`, 409);
  } finally {
    await session.endSession();
  }
};

/** Coupon, reward redemption and reward earning for a booking that just got paid. */
export const applyBookingPerks = async (booking, session) => {
  const userId = booking.userId;

  if (booking.userCouponId) {
    await markCollectedCouponUsed({
      userId,
      couponId: booking.userCouponId,
      bookingId: booking._id,
      session,
    });
  }

  const redeemed = Number(booking.rewardPointsRedeemed || 0);

  if (redeemed > 0) {
    const rewardUser = await User.findOneAndUpdate(
      { _id: userId, rewardPoints: { $gte: redeemed } },
      { $inc: { rewardPoints: -redeemed } },
      { new: true, session }
    );

    if (!rewardUser) {
      throw createHttpError("Insufficient reward points at time of deduction", 409);
    }

    await RewardTransaction.create(
      [
        {
          user: userId,
          type: "redeem",
          points: redeemed,
          balanceBefore: Number((rewardUser.rewardPoints + redeemed).toFixed(2)),
          balanceAfter: Number(rewardUser.rewardPoints.toFixed(2)),
          bookingId: booking._id,
        },
      ],
      { session }
    );
    return 0;
  }

  const amount = Number(booking.amount || 0);
  if (amount <= 0) return 0;

  const earningUser = await User.findById(userId).select("membership").session(session);
  const rate = await getRewardEarnRateForMembership(null, earningUser?.membership);
  const earnedPoints = Number((amount * rate).toFixed(2));
  if (earnedPoints <= 0) return 0;

  const rewardUser = await User.findByIdAndUpdate(
    userId,
    { $inc: { rewardPoints: earnedPoints } },
    { new: true, session }
  );
  if (!rewardUser) throw createHttpError("User not found for reward credit", 404);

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

  return earnedPoints;
};

// Takes back the points this booking earned, as far as the balance allows.
const reverseEarnedRewardPoints = async (booking, session) => {
  const earned = await RewardTransaction.find({
    bookingId: booking._id,
    user: booking.userId,
    type: "earn",
  })
    .select("points")
    .session(session);
  const earnedPoints = earned.reduce((total, item) => total + item.points, 0);
  if (earnedPoints <= 0) return;

  const user = await User.findById(booking.userId).select("rewardPoints").session(session);
  const balanceBefore = Number((user?.rewardPoints ?? 0).toFixed(2));
  const points = Number(Math.min(earnedPoints, balanceBefore).toFixed(2));
  if (points <= 0) return;

  const balanceAfter = Number((balanceBefore - points).toFixed(2));
  await User.updateOne(
    { _id: booking.userId },
    { $set: { rewardPoints: balanceAfter } },
    { session }
  );

  // RewardTransaction points start at 1.
  if (points >= 1) {
    await RewardTransaction.create(
      [
        {
          user: booking.userId,
          type: "reversal",
          points,
          balanceBefore,
          balanceAfter,
          bookingId: booking._id,
        },
      ],
      { session }
    );
  }
};

/**
 * Cancel a paid booking the same way movie cancellation does: seats are released
 * and the amount paid goes to the user's wallet, whatever the payment method.
 */
export const cancelPaidBooking = async ({ res, Model, booking, startsAt, onCancel }) => {
  if (booking.status === "cancelled") {
    return res.status(400).json({ success: false, message: "Booking already cancelled" });
  }

  if (booking.status !== "paid" || (startsAt && startsAt.getTime() < Date.now())) {
    return res.status(400).json({ success: false, message: "Booking cannot be cancelled" });
  }

  const session = await mongoose.startSession();
  let cancelled;

  try {
    await session.withTransaction(async () => {
      cancelled = await Model.findOneAndUpdate(
        { _id: booking._id, status: "paid" },
        { $set: { status: "cancelled" } },
        { new: true, session }
      );
      if (!cancelled) throw createHttpError("Booking cannot be cancelled", 400);
      if (await CheckIn.exists({ bookingId: booking._id }).session(session)) {
        throw createHttpError("This ticket has already been scanned at the entry, so it cannot be cancelled.", 400);
      }

      const payment = await Payment.findOne({
        bookingId: booking._id,
        status: "success",
      }).session(session);
      if (!payment) throw createHttpError("Payment not found", 404);

      // Queued for the admin, who approves it and credits the wallet.
      payment.status = "refund_initiated";
      await payment.save({ session });
      await reverseEarnedRewardPoints(booking, session);

      await BookedSeat.deleteMany({ bookingId: booking._id }, { session });
      if (onCancel) await onCancel(session, cancelled);
    });
  } finally {
    await session.endSession();
  }

  // Only sport bookings are cancelled through here.
  const event = { userId: String(booking.userId), bookingId: String(booking._id) };
  emitAppEvent("booking:cancelled", { ...event, category: "sport" });

  return res.status(200).json({
    success: true,
    message: "Booking cancelled. The refund will be added to your wallet once approved.",
    data: cancelled,
  });
};
