// Payment handlers shared by events and gaming, which both use the movie Booking
// collection. Every lookup is filtered by showType so one category cannot pay
// another category's booking.
import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import User from "../../user/model/User.js";
import { WalletTransaction } from "../../wallet/model/WalletTransaction.js";
import { razorpay } from "../../../config/razorpay.js";
import { recordPaymentOrder } from "../../../utils/paymentOrder.js";
import { emitAppEvent } from "../../../utils/appEvents.js";
import { resolveCouponApplication } from "../../offers/service/offers.service.js";
import { assertTicketLimitForMembership } from "../../subscription/service/pro-perks.service.js";
import {
  createBookedSeatsForBooking,
  ensureSeatsNotBooked,
  finalizeSeatLocksAfterBooking,
  resolveBookingShowId,
  withPaymentIdempotency,
} from "../../movies/services/booking-finalization.service.js";
import { assertSeatLocksOwnedByUser } from "../../movies/services/seat-lock.service.js";
import {
  buildShowId,
  normalizeShowSlot,
  normalizeString,
  toIdString,
} from "../../movies/utils/show.utils.js";
import {
  applyBookingPerks,
  assertOrderRecorded,
  completeCapturedPayment,
  createHttpError,
  fetchPaymentDetails,
} from "./booking-payment.service.js";

const MIN_REWARD_POINTS_TO_ELIGIBLE = 150;
const REWARD_REDEEM_POINTS = 100;
const REWARD_REDEEM_DISCOUNT = 100;

const normalizeSeatIds = (seatIds) =>
  Array.from(
    new Set((Array.isArray(seatIds) ? seatIds : []).map(normalizeString).filter(Boolean))
  );

// A booking without seat ids is a single ticket.
const ticketCount = (seatIds) => Math.max(seatIds.length, 1);

const sendError = (res, error, fallback) => {
  console.error(error);
  res.status(error.statusCode || 500).json({
    message: error.statusCode ? error.message : fallback,
  });
};

/**
 * @param showType     "event" or "gaming" (also the payment purpose)
 * @param idField      request body field that may carry the item id
 * @param loadPrice    (itemId, session) -> price of one ticket, or null if missing
 * @param assertCapacity optional ({ itemId, quantity, session, lock, booking })
 * @param resolveOrder optional (body, session) -> { show, seatIds, subtotal, tickets }
 *                     for sections priced by ticket type instead of loadPrice
 * @param requireSeatLocks whether chosen seats must be held by the payer
 */
export const createShowPaymentHandlers = ({
  showType,
  label,
  idField,
  loadPrice,
  assertCapacity = async () => {},
  requireSeatLocks = false,
  resolveOrder,
}) => {
  const resolveShow = (body) => {
    const itemId = toIdString(body.itemId || body[idField] || body.movieId);
    const cinemaId = normalizeString(body.cinemaId);
    const date = normalizeString(body.showDate);
    const slot = normalizeShowSlot(body.showSlot);
    const showId = buildShowId({ itemId, cinemaId, showDate: date, showSlot: slot });

    return { itemId: itemId.toLowerCase(), cinemaId, date, slot, showId };
  };

  // `subtotal` stays undefined for sections with one price per ticket.
  const buildOrder = async (body, session = null) =>
    resolveOrder
      ? resolveOrder(body, session)
      : { show: resolveShow(body), seatIds: normalizeSeatIds(body.seatIds) };

  const assertSeatsAvailable = async ({ showId, seatIds, userId, session = null }) => {
    if (!seatIds.length) return;

    const availability = await ensureSeatsNotBooked({ showId, seatIds, session });
    if (!availability.available) {
      throw createHttpError("Seat no longer available", 409);
    }

    if (requireSeatLocks) {
      const locks = await assertSeatLocksOwnedByUser({ showId, seatIds, userId });
      if (!locks.valid) throw createHttpError("Seat no longer available", 409);
    }
  };

  const priceBooking = async ({ req, show, seatIds, subtotal, session = null }) => {
    const { coupon, redeemReward = false } = req.body;
    const userId = req.user.id;

    await assertTicketLimitForMembership(seatIds, req.user.membership);

    if (coupon && redeemReward) {
      throw createHttpError("Coupon and reward redemption cannot be applied together", 400);
    }

    const quantity = ticketCount(seatIds);
    let total = subtotal;

    if (total === undefined) {
      const price = await loadPrice(show.itemId, session);
      if (price === null) throw createHttpError(`${label} not found`, 404);
      if (!Number.isFinite(price) || price < 0) {
        throw createHttpError("Ticket price is unavailable", 400);
      }
      total = price * quantity;
    }

    await assertCapacity({ itemId: show.itemId, quantity, session });
    await assertSeatsAvailable({ showId: show.showId, seatIds, userId, session });

    let couponApplication = null;
    let rewardDiscount = 0;
    let rewardPointsToRedeem = 0;

    if (coupon) {
      couponApplication = await resolveCouponApplication({
        userId,
        couponInput: coupon,
        amount: total,
        bookingType: showType,
        itemId: show.itemId,
        session,
      });
      total -= couponApplication.discountAmount;
    }

    if (redeemReward) {
      const user = await User.findById(userId).select("rewardPoints").session(session);
      if (!user) throw createHttpError("User not found", 404);

      if (user.rewardPoints < MIN_REWARD_POINTS_TO_ELIGIBLE) {
        throw createHttpError("At least 150 reward points are required to redeem", 400);
      }

      rewardDiscount = REWARD_REDEEM_DISCOUNT;
      rewardPointsToRedeem = REWARD_REDEEM_POINTS;
      total -= rewardDiscount;
    }

    return {
      total: Number(Math.max(total, 0).toFixed(2)),
      couponApplication,
      rewardDiscount,
      rewardPointsToRedeem,
    };
  };

  const preparePayment = async (req, res) => {
    try {
      const { show, seatIds, subtotal } = await buildOrder(req.body);

      if (!show.showId) {
        throw createHttpError("Missing booking details", 400);
      }

      const pricing = await priceBooking({ req, show, seatIds, subtotal });

      res.json({
        finalAmount: pricing.total,
        verifiedSeats: seatIds,
        rewardDiscount: pricing.rewardDiscount,
        rewardPointsToRedeem: pricing.rewardPointsToRedeem,
        showId: show.showId,
      });
    } catch (error) {
      sendError(res, error, "Payment validation failed");
    }
  };

  const createOrder = async (req, res) => {
    const session = await mongoose.startSession();

    try {
      session.startTransaction();

      const userId = req.user.id;
      const { show, seatIds, subtotal, tickets } = await buildOrder(req.body, session);

      if (!show.showId) {
        throw createHttpError("Missing required fields", 400);
      }

      const { total, couponApplication, rewardDiscount, rewardPointsToRedeem } =
        await priceBooking({ req, show, seatIds, subtotal, session });

      const [booking] = await Booking.create(
        [
          {
            userId,
            itemId: show.itemId,
            cinemaId: show.cinemaId,
            date: show.date,
            slot: show.slot,
            showId: show.showId,
            seatIds,
            tickets,
            amount: total,
            coupon: couponApplication ? couponApplication.code : null,
            couponId: couponApplication ? couponApplication.couponId : null,
            userCouponId: couponApplication ? couponApplication.userCouponId : null,
            couponDiscount: couponApplication ? couponApplication.discountAmount : 0,
            showType,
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
        receipt: booking._id.toString(),
      });

      await Booking.findByIdAndUpdate(
        booking._id,
        { $set: { razorpayOrderId: order.id } },
        { session }
      );
      await recordPaymentOrder({
        orderId: order.id,
        userId,
        purpose: showType,
        refId: booking._id,
        amountPaise,
      });

      await session.commitTransaction();

      res.json({
        bookingId: booking._id,
        razorpayOrderId: order.id,
        amount: total,
        currency: "INR",
        rewardDiscount,
        rewardPointsRedeemed: rewardPointsToRedeem,
        showId: show.showId,
      });
    } catch (error) {
      if (session.inTransaction()) await session.abortTransaction();
      sendError(res, error, "Order creation failed");
    } finally {
      await session.endSession();
    }
  };

  const findOwnBooking = (bookingId, userId, session = null) =>
    mongoose.isValidObjectId(bookingId)
      ? Booking.findOne({ _id: bookingId, userId, showType }).session(session)
      : null;

  // Marks the booking paid and records its seats, payment and perks.
  const finalizeBooking = async ({ booking, payment, session }) => {
    const showId = booking.showId || resolveBookingShowId(booking);
    const seatIds = normalizeSeatIds(booking.seatIds);

    await assertCapacity({
      itemId: toIdString(booking.itemId),
      quantity: ticketCount(seatIds),
      session,
      lock: true,
      booking,
    });
    await assertSeatsAvailable({ showId, seatIds, userId: booking.userId, session });

    booking.status = "paid";
    booking.paymentId = payment.paymentId;
    booking.showId = showId;
    booking.seatIds = seatIds;
    await booking.save({ session });

    if (seatIds.length) {
      await createBookedSeatsForBooking({
        booking,
        paymentId: payment.paymentId,
        showType,
        session,
      });
    }

    const [record] = await Payment.create(
      [{ ...payment, bookingId: booking._id, amount: booking.amount, status: "success" }],
      { session }
    );
    const earnedPoints = await applyBookingPerks(booking, session);

    return { showId, seatIds, earnedPoints, record };
  };

  const releaseSeatsAfterPayment = async ({ showId, seatIds, bookingId, userId }) => {
    if (!seatIds.length) return;

    try {
      await finalizeSeatLocksAfterBooking({ showId, seatIds, bookingId, userId });
    } catch (error) {
      console.error(`Post-${showType} booking seat cleanup failed:`, error);
    }
  };

  const verifyPayment = async (req, res) => {
    try {
      const {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
        bookingId,
      } = req.body;
      const userId = req.user.id;

      const existing = await findOwnBooking(bookingId, userId);
      if (!existing) throw createHttpError("Booking not found", 404);

      // A retry of a payment that already went through.
      if (existing.status === "paid" && existing.paymentId === paymentId) {
        return res.json({
          success: true,
          alreadyPaid: true,
          bookingId: String(existing._id),
          paymentId,
          earnedPoints: 0,
        });
      }

      const details = await fetchPaymentDetails(paymentId);
      let paid;

      const result = await completeCapturedPayment({
        orderId,
        paymentId,
        signature,
        userId,
        purpose: showType,
        bookingId,
        complete: async (session) => {
          const booking = await findOwnBooking(bookingId, userId, session);
          if (!booking || booking.status !== "pending") {
            throw createHttpError("Booking is not payable", 400);
          }

          paid = await finalizeBooking({
            booking,
            payment: {
              orderId,
              paymentId,
              signature,
              method: details.method || "razorpay",
              currency: details.currency || "INR",
            },
            session,
          });

          return {
            success: true,
            bookingId: String(booking._id),
            paymentId,
            earnedPoints: paid.earnedPoints,
            showId: paid.showId,
          };
        },
        failBooking: async (session) => {
          await Booking.updateOne(
            { _id: bookingId, userId, showType, status: "pending" },
            { $set: { status: "failed" } },
            { session }
          );
        },
      });

      emitAppEvent("booking:confirmed", {
        userId: String(userId),
        bookingId: String(bookingId),
        category: showType,
      });
      await releaseSeatsAfterPayment({
        showId: paid.showId,
        seatIds: paid.seatIds,
        bookingId,
        userId,
      });

      res.json(result);
    } catch (error) {
      sendError(res, error, "Payment verification failed");
    }
  };

  const markPaymentFailed = async (req, res) => {
    try {
      const { bookingId } = req.body;

      if (mongoose.isValidObjectId(bookingId)) {
        await Booking.updateOne(
          { _id: bookingId, userId: req.user.id, showType, status: "pending" },
          { $set: { status: "failed" } }
        );
      }

      res.json({ success: true });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: "Failed to update payment status" });
    }
  };

  const payWithWallet = async (req, res) => {
    try {
      const userId = toIdString(req.user?.id);
      const { bookingId } = req.body;

      if (!userId || !bookingId) {
        return res.status(400).json({ message: "Missing booking details" });
      }

      const result = await withPaymentIdempotency({
        idempotencyKey: `${showType}:wallet:${userId}:${bookingId}`,
        handler: async () => {
          const session = await mongoose.startSession();
          let response;
          let paid;

          try {
            await session.withTransaction(async () => {
              paid = null;
              const booking = await findOwnBooking(bookingId, userId, session);
              if (!booking) throw createHttpError("Booking not found", 404);

              if (booking.status === "paid") {
                response = {
                  success: true,
                  alreadyPaid: true,
                  bookingId: String(booking._id),
                  paymentId: booking.paymentId || null,
                  earnedPoints: 0,
                };
                return;
              }

              if (booking.status !== "pending") {
                throw createHttpError("Booking is not payable", 400);
              }

              await assertOrderRecorded({ bookingId, userId, purpose: showType, session });

              const amount = Number((booking.amount ?? 0).toFixed(2));
              const user = await User.findOneAndUpdate(
                { _id: userId, walletBalance: { $gte: amount } },
                { $inc: { walletBalance: -amount } },
                { new: true, session }
              );
              if (!user) throw createHttpError("Insufficient wallet balance", 400);

              const balanceAfter = Number((user.walletBalance ?? 0).toFixed(2));
              const paymentId = `${booking._id}_${Date.now()}`;

              paid = await finalizeBooking({
                booking,
                payment: {
                  orderId: `wallet_order_${booking._id}`,
                  paymentId,
                  signature: "wallet",
                  method: "wallet",
                  currency: "INR",
                },
                session,
              });

              if (amount > 0) {
                await WalletTransaction.create(
                  [
                    {
                      user: userId,
                      type: "debit",
                      source: "booking_payment",
                      amount,
                      balanceBefore: Number((balanceAfter + amount).toFixed(2)),
                      balanceAfter,
                      status: "success",
                      note: `${label} booking payment (${booking._id})`,
                      booking: booking._id,
                      payment: paid.record._id,
                    },
                  ],
                  { session }
                );
              }

              response = {
                success: true,
                bookingId: String(booking._id),
                paymentId,
                walletBalance: balanceAfter,
                earnedPoints: paid.earnedPoints,
                showId: paid.showId,
              };
            });
          } finally {
            await session.endSession();
          }

          if (paid) {
            emitAppEvent("booking:confirmed", {
              userId,
              bookingId: String(bookingId),
              category: showType,
            });
            await releaseSeatsAfterPayment({
              showId: paid.showId,
              seatIds: paid.seatIds,
              bookingId,
              userId,
            });
          }

          return response;
        },
      });

      return res.json(result);
    } catch (error) {
      return sendError(res, error, "Wallet payment failed");
    }
  };

  return { preparePayment, createOrder, verifyPayment, markPaymentFailed, payWithWallet };
};
