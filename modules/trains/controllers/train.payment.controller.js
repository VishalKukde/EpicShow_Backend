import mongoose from "mongoose";
import { razorpay } from "../../../config/razorpay.js";
import Payment from "../../movies/models/Payment.js";
import User from "../../user/model/User.js";
import { WalletTransaction } from "../../wallet/model/WalletTransaction.js";
import Train from "../models/Train.js";
import TrainBooking from "../models/TrainBooking.js";
import TrainSeatCount from "../models/TrainSeatCount.js";
import { generatePNR } from "./train.controller.js";
import { recordPaymentOrder } from "../../../utils/paymentOrder.js";
import { emitAppEvent } from "../../../utils/appEvents.js";
import {
  completeCapturedPayment,
  createHttpError,
  fetchPaymentDetails,
} from "../../sports/services/booking-payment.service.js";


const TRAIN_TAX_RATE = 0.18;
const TRAIN_DAILY_SEAT_LIMIT = 10;

const getUserId = (req) => req.user?.id;

// Seats are allotted by the server when payment succeeds; until then they are placeholders.
const normalizePassengers = (passengers = []) =>
  passengers.map((passenger, index) => ({
    name: passenger.name,
    age: Number(passenger.age),
    gender: passenger.gender,
    seatNumber: `TBA${index + 1}`,
  }));

const toBookingMethod = (method, fallback) =>
  ["card", "upi", "wallet", "netbanking"].includes(method) ? method : fallback || "card";

const calculateTrainFare = (price, seatCount) => {
  const baseAmount = Number(price || 0) * Number(seatCount || 0);
  const taxAmount = Number((baseAmount * TRAIN_TAX_RATE).toFixed(2));
  const finalAmount = Number((baseAmount + taxAmount).toFixed(2));
  return { baseAmount, taxAmount, finalAmount };
};

const startOfUtcDay = (value) => {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return null;
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
};

const tomorrowStartUtc = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
};

const normalizeFutureJourneyDate = (value) => {
  const date = startOfUtcDay(value);
  if (!date) return null;
  return date;
};

const isBeforeTomorrow = (date) => date.getTime() < tomorrowStartUtc().getTime();

const getSeatAvailability = async (trainId, journeyDate, session = null) => {
  const counter = await TrainSeatCount.findOne({ trainId, journeyDate }).session(session);
  const confirmedSeats = Number(counter?.confirmedSeats || 0);
  const waitlistCount = Number(counter?.waitlistCount || 0);
  return {
    capacity: Number(counter?.capacity || TRAIN_DAILY_SEAT_LIMIT),
    confirmedSeats,
    waitlistCount,
    availableSeats: Math.max(Number(counter?.capacity || TRAIN_DAILY_SEAT_LIMIT) - confirmedSeats, 0),
  };
};

const allocateTrainSeatsForBooking = async ({ booking, session }) => {
  const seatCount = booking.seats.length;
  const journeyDate = startOfUtcDay(booking.journeyDate);
  // Writing the counter first makes concurrent allocations for this train and date
  // conflict, so two bookings cannot pick the same seat.
  const counter = await TrainSeatCount.findOneAndUpdate(
    { trainId: booking.trainId, journeyDate },
    {
      $set: { updatedAt: new Date() },
      $setOnInsert: {
        capacity: TRAIN_DAILY_SEAT_LIMIT,
        confirmedSeats: 0,
        waitlistCount: 0,
      },
    },
    { upsert: true, new: true, session }
  );

  const capacity = Number(counter.capacity || TRAIN_DAILY_SEAT_LIMIT);
  const others = await TrainBooking.find({
    _id: { $ne: booking._id },
    trainId: booking.trainId,
    journeyDate,
    status: "confirmed",
  })
    .select("seats")
    .session(session)
    .lean();
  const taken = new Set(others.flatMap((other) => other.seats || []));
  const freeSeats = Array.from(
    { length: capacity },
    (_, index) => `T${String(index + 1).padStart(3, "0")}`
  ).filter((seat) => !taken.has(seat));

  const confirmedSeatCount = Math.min(
    Math.max(capacity - Number(counter.confirmedSeats || 0), 0),
    freeSeats.length,
    seatCount
  );
  const waitlistSeatCount = seatCount - confirmedSeatCount;
  const waitlistStart = Number(counter.waitlistCount || 0) + 1;
  const waitlistNumbers = Array.from(
    { length: waitlistSeatCount },
    (_, index) => waitlistStart + index
  );

  const assigned = [
    ...freeSeats.slice(0, confirmedSeatCount),
    ...waitlistNumbers.map((number) => `WL${number}`),
  ];
  booking.seats = assigned;
  booking.passengerDetails.forEach((passenger, index) => {
    passenger.seatNumber = assigned[index];
  });

  counter.confirmedSeats = Number(counter.confirmedSeats || 0) + confirmedSeatCount;
  counter.waitlistCount = Number(counter.waitlistCount || 0) + waitlistSeatCount;
  await counter.save({ session });

  return {
    confirmedSeatCount,
    waitlistNumbers,
    seatStatus:
      waitlistSeatCount === 0
        ? "confirmed"
        : confirmedSeatCount === 0
          ? "waitlisted"
          : "partial_waitlisted",
  };
};

const getTrainPaymentMeta = (train) => {
  const title = train?.trainName
    ? `${train.trainName}${train.trainNumber ? ` #${train.trainNumber}` : ""}`
    : "Train booking";
  const details = train?.fromStation && train?.toStation
    ? `${train.fromStation} to ${train.toStation}`
    : "Train journey";

  return {
    bookingType: "train",
    showType: "train",
    title,
    details,
  };
};

const markTrainBookingPaymentFailed = async ({
  bookingId,
  userId,
  orderId = null,
  paymentId = null,
  signature = "failed",
  method = "upi",
  session = null,
}) => {
  if (!mongoose.isValidObjectId(bookingId) || !userId) return null;

  const booking = await TrainBooking.findOne({
    _id: bookingId,
    userId,
    status: "pending",
  }).session(session);
  if (!booking) return null;

  const failedPaymentId = paymentId || `train_failed_${booking._id}_${Date.now()}`;
  const failedOrderId = orderId || booking.razorpayOrderId || `train_failed_order_${booking._id}`;
  const paymentMethod = method || booking.payment?.method || "upi";
  const train = await Train.findById(booking.trainId)
    .select("trainName trainNumber fromStation toStation")
    .session(session);
  const paymentMeta = getTrainPaymentMeta(train);

  booking.status = "failed";
  booking.payment = {
    transactionId: failedPaymentId,
    amount: booking.totalPrice,
    method: paymentMethod,
    status: "failed",
    orderId: failedOrderId,
    signature,
    currency: booking.payment?.currency || "INR",
  };
  await booking.save({ session });

  await Payment.findOneAndUpdate(
    { bookingId: booking._id },
    {
      $setOnInsert: {
        bookingId: booking._id,
        ...paymentMeta,
        orderId: failedOrderId,
        paymentId: failedPaymentId,
        signature,
        method: paymentMethod,
        amount: booking.totalPrice,
        currency: booking.payment.currency || "INR",
        status: "failed",
      },
    },
    { upsert: true, new: true, session }
  );

  return booking;
};

export const prepareTrainPayment = async (req, res) => {
  try {
    const { trainId, seats = [], journeyDate } = req.body;

    if (!trainId || !Array.isArray(seats) || seats.length === 0) {
      return res.status(400).json({ message: "Missing train seats" });
    }

    const selectedJourneyDate = normalizeFutureJourneyDate(journeyDate);
    if (!selectedJourneyDate || isBeforeTomorrow(selectedJourneyDate)) {
      return res.status(400).json({ message: "Journey date must be from tomorrow onward" });
    }

    const train = await Train.findById(trainId).select("price");
    if (!train) {
      return res.status(404).json({ message: "Train not found" });
    }

    const fare = calculateTrainFare(train.price, seats.length);
    const availability = await getSeatAvailability(trainId, selectedJourneyDate);

    res.json({
      ...fare,
      taxRate: TRAIN_TAX_RATE,
      verifiedSeats: seats,
      availability,
      seatStatus: availability.availableSeats >= seats.length ? "confirmed" : "waitlisted",
      waitlistStart:
        availability.availableSeats >= seats.length
          ? null
          : availability.waitlistCount + 1,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Train payment validation failed" });
  }
};

export const createTrainOrder = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = getUserId(req);
    const {
      trainId,
      seats = [],
      passengers = [],
      passengerDetails = passengers,
      journeyDate,
      showType= "train",
      paymentMethod = "upi",
    } = req.body;

    if (!userId || !trainId || !Array.isArray(seats) || seats.length === 0) {
      await session.abortTransaction();
      return res.status(400).json({ message: "Missing train booking details" });
    }

    const normalizedPassengers = normalizePassengers(passengerDetails);
    if (
      normalizedPassengers.length !== seats.length ||
      normalizedPassengers.length > TRAIN_DAILY_SEAT_LIMIT
    ) {
      await session.abortTransaction();
      return res.status(400).json({
        message: "Passenger details must match selected seats",
      });
    }

    const selectedJourneyDate = normalizeFutureJourneyDate(journeyDate);
    if (!selectedJourneyDate || isBeforeTomorrow(selectedJourneyDate)) {
      await session.abortTransaction();
      return res.status(400).json({ message: "Journey date must be from tomorrow onward" });
    }

    const train = await Train.findById(trainId).select("price").session(session);
    if (!train) {
      await session.abortTransaction();
      return res.status(404).json({ message: "Train not found" });
    }

    const fare = calculateTrainFare(train.price, normalizedPassengers.length);
    const amount = fare.finalAmount;

    const [booking] = await TrainBooking.create(
      [
        {
          trainId,
          userId,
          pnr: generatePNR(),
          seats: normalizedPassengers.map((passenger) => passenger.seatNumber),
          passengerDetails: normalizedPassengers,
          baseAmount: fare.baseAmount,
          taxAmount: fare.taxAmount,
          totalPrice: amount,
          journeyDate: selectedJourneyDate,
          status: "pending",
          seatStatus: "pending",
          showType: showType || "train",
          payment: {
            amount,
            method: paymentMethod,
            status: "pending",
          },
        },
      ],
      { session }
    );

    const amountPaise = Math.round(amount * 100);
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: "INR",
      receipt: booking._id.toString(),
    });

    await recordPaymentOrder({
      orderId: order.id,
      userId,
      purpose: "train",
      refId: booking._id,
      amountPaise,
    });

    booking.razorpayOrderId = order.id;
    booking.payment.orderId = order.id;
    await booking.save({ session });

    await session.commitTransaction();

    res.json({
      bookingId: booking._id,
      pnr: booking.pnr,
      razorpayOrderId: order.id,
      amount,
      baseAmount: fare.baseAmount,
      taxAmount: fare.taxAmount,
      taxRate: TRAIN_TAX_RATE,
      currency: "INR",
    });
  } catch (err) {
    await session.abortTransaction();
    console.error(err);
    res.status(500).json({ message: "Train order creation failed" });
  } finally {
    session.endSession();
  }
};

export const verifyTrainPayment = async (req, res) => {
  const userId = getUserId(req);
  const {
    bookingId,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
  } = req.body;

  try {
    if (!mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ message: "Missing booking details" });
    }

    const existing = await TrainBooking.findOne({ _id: bookingId, userId });
    if (!existing) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (
      existing.status === "confirmed" &&
      existing.payment?.transactionId === razorpay_payment_id
    ) {
      return res.json({ success: true, bookingId: existing._id, pnr: existing.pnr });
    }

    const result = await completeCapturedPayment({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
      userId,
      purpose: "train",
      bookingId,
      complete: async (session) => {
        const booking = await TrainBooking.findOne({ _id: bookingId, userId }).session(session);
        if (!booking || booking.status !== "pending") {
          throw createHttpError("Booking is not payable", 400);
        }

        const train = await Train.findById(booking.trainId)
          .select("trainName trainNumber fromStation toStation")
          .session(session);
        const seatAllocation = await allocateTrainSeatsForBooking({ booking, session });
        const paymentDetails = await fetchPaymentDetails(razorpay_payment_id);

        booking.status = "confirmed";
        booking.seatStatus = seatAllocation.seatStatus;
        booking.confirmedSeatCount = seatAllocation.confirmedSeatCount;
        booking.waitlistNumbers = seatAllocation.waitlistNumbers;
        booking.payment = {
          transactionId: razorpay_payment_id,
          amount: booking.totalPrice,
          method: toBookingMethod(paymentDetails.method, booking.payment?.method),
          status: "success",
          orderId: razorpay_order_id,
          signature: razorpay_signature,
          currency: paymentDetails.currency || "INR",
        };
        await booking.save({ session });

        await Payment.create(
          [
            {
              bookingId: booking._id,
              ...getTrainPaymentMeta(train),
              orderId: razorpay_order_id,
              paymentId: razorpay_payment_id,
              signature: razorpay_signature,
              method: paymentDetails.method,
              amount: booking.totalPrice,
              currency: paymentDetails.currency || "INR",
              status: "success",
            },
          ],
          { session }
        );

        return {
          success: true,
          bookingId: booking._id,
          pnr: booking.pnr,
          seatStatus: booking.seatStatus,
          waitlistNumbers: booking.waitlistNumbers,
        };
      },
      failBooking: async (session) => {
        const booking = await TrainBooking.findOne({ _id: bookingId, userId }).session(session);
        if (!booking) return {};

        if (booking.status === "pending") {
          booking.status = "failed";
          booking.payment.status = "failed";
          await booking.save({ session });
        }

        const train = await Train.findById(booking.trainId)
          .select("trainName trainNumber fromStation toStation")
          .session(session);
        return getTrainPaymentMeta(train);
      },
    });

    emitAppEvent("booking:confirmed", {
      userId: String(userId),
      bookingId: String(bookingId),
      category: "train",
    });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({
      message: err.statusCode ? err.message : "Train payment verification failed",
    });
  }
};

export const markTrainPaymentFailed = async (req, res) => {
  try {
    const {
      bookingId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      method,
    } = req.body;

    const booking = await markTrainBookingPaymentFailed({
      bookingId,
      userId: getUserId(req),
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature || "failed",
      method,
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    res.json({ success: true, bookingId: booking._id, pnr: booking.pnr });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update train payment status" });
  }
};

export const payTrainWithWallet = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const userId = getUserId(req);
    const { bookingId } = req.body;

    if (!userId || !mongoose.isValidObjectId(bookingId)) {
      return res.status(400).json({ message: "Missing booking details" });
    }

    let result;
    let confirmedNow = false;
    await session.withTransaction(async () => {
      confirmedNow = false;
      const booking = await TrainBooking.findOne({ _id: bookingId, userId }).session(session);
      if (!booking) {
        throw createHttpError("Booking not found", 404);
      }

      if (booking.status === "confirmed") {
        result = { success: true, bookingId: booking._id, pnr: booking.pnr };
        return;
      }

      if (booking.status !== "pending") {
        throw createHttpError("Booking is not payable", 400);
      }

      const amount = Number(booking.totalPrice || 0);
      const user = await User.findById(userId).session(session);
      if (!user) {
        throw createHttpError("User not found", 404);
      }

      const balanceBefore = Number(user.walletBalance || 0);
      if (balanceBefore < amount) {
        throw createHttpError("Insufficient wallet balance", 400);
      }

      const seatAllocation = await allocateTrainSeatsForBooking({ booking, session });

      const updatedUser = await User.findOneAndUpdate(
        { _id: userId, walletBalance: { $gte: amount } },
        { $inc: { walletBalance: -amount } },
        { new: true, session }
      );

      if (!updatedUser) {
        throw createHttpError("Unable to deduct wallet balance", 409);
      }

      const balanceAfter = Number(updatedUser.walletBalance || 0);
      const paymentId = `train_wallet_${booking._id}_${Date.now()}`;

      booking.status = "confirmed";
      booking.seatStatus = seatAllocation.seatStatus;
      booking.confirmedSeatCount = seatAllocation.confirmedSeatCount;
      booking.waitlistNumbers = seatAllocation.waitlistNumbers;
      booking.payment = {
        transactionId: paymentId,
        amount,
        method: "wallet",
        status: "success",
        orderId: `wallet_order_${booking._id}`,
        signature: "wallet",
        currency: "INR",
      };
      await booking.save({ session });

      const [payment] = await Payment.create(
        [
          {
            bookingId: booking._id,
            orderId: `wallet_order_${booking._id}`,
            paymentId,
            signature: "wallet",
            method: "wallet",
            amount,
            currency: "INR",
            status: "success",
          },
        ],
        { session }
      );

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
              note: `Train booking payment (${booking._id})`,
              booking: booking._id,
              payment: payment._id,
            },
          ],
          { session }
        );
      }

      result = {
        success: true,
        bookingId: booking._id,
        pnr: booking.pnr,
        seatStatus: booking.seatStatus,
        waitlistNumbers: booking.waitlistNumbers,
        walletBalance: balanceAfter,
      };
      confirmedNow = true;
    });

    if (confirmedNow) {
      emitAppEvent("booking:confirmed", {
        userId: String(userId),
        bookingId: String(bookingId),
        category: "train",
      });
    }
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({
      message: err.statusCode ? err.message : "Train wallet payment failed",
    });
  } finally {
    session.endSession();
  }
};
