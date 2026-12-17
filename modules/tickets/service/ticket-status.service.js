// Decides whether a booking is currently good for entry. Read-only.
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import SportBooking from "../../sports/models/Booking.js";
import TrainBooking from "../../trains/models/TrainBooking.js";
// Registers the Train model that TrainBooking populates.
import "../../trains/models/Train.js";
import { showStartsAtIST } from "../../sports/services/booking-payment.service.js";

const HOUR_MS = 60 * 60 * 1000;

// How long after the start time a ticket still admits its holder.
const SHOW_GRACE_MS = 6 * HOUR_MS;
const JOURNEY_GRACE_MS = 24 * HOUR_MS;

const isOver = (startsAt, graceMs) =>
  Boolean(startsAt) && Date.now() > startsAt.getTime() + graceMs;

/**
 * Movie, event, gaming and sport bookings. "expired" is also written to paid
 * bookings once the show starts, so it is the payment that proves the sale.
 */
const showInvalidReason = async (booking, startsAt) => {
  if (!["paid", "expired"].includes(booking.status)) {
    return `Booking is ${booking.status}`;
  }

  const paid = await Payment.exists({
    bookingId: booking._id,
    status: "success",
    ...(booking.paymentId && { paymentId: booking.paymentId }),
  });
  if (!paid) return "No successful payment (unpaid or refunded)";

  return isOver(startsAt, SHOW_GRACE_MS) ? "The show is over" : null;
};

const trainInvalidReason = async (booking, startsAt) => {
  if (booking.status !== "confirmed") return `Booking is ${booking.status}`;
  if (booking.payment?.status !== "success") return "Payment is not complete";

  // An admin refund changes only the payment record, not the booking.
  const record = booking.payment.transactionId
    ? await Payment.findOne({ paymentId: booking.payment.transactionId }).select("status")
    : null;
  if (record && record.status !== "success") return "Payment was refunded or not completed";

  return isOver(startsAt, JOURNEY_GRACE_MS) ? "The journey is over" : null;
};

const loaders = {
  b: (filter) => Booking.findOne(filter),
  s: (filter) => SportBooking.findOne(filter),
  t: (filter) =>
    TrainBooking.findOne(filter).populate(
      "trainId",
      "trainName trainNumber fromStation toStation departureTime"
    ),
};

const startTimeOf = (kind, booking) => {
  if (kind === "s") return showStartsAtIST(booking.schedule?.date, booking.schedule?.time);
  if (kind === "t") {
    const date = booking.journeyDate?.toISOString().slice(0, 10);
    return showStartsAtIST(date, booking.trainId?.departureTime);
  }
  return showStartsAtIST(booking.date, booking.slot);
};

const evaluate = async (kind, booking) => {
  const check = kind === "t" ? trainInvalidReason : showInvalidReason;
  const reason = await check(booking, startTimeOf(kind, booking));
  return { kind, booking, valid: !reason, reason };
};

/** Looks up one booking of a known kind. Returns null when it does not exist. */
export const findTicket = async (kind, bookingId) => {
  const booking = await loaders[kind]({ _id: bookingId });
  return booking ? evaluate(kind, booking) : null;
};

/** Looks through every category for a booking that belongs to this user. */
export const findOwnTicket = async (bookingId, userId) => {
  for (const kind of Object.keys(loaders)) {
    const booking = await loaders[kind]({ _id: bookingId, userId });
    if (booking) return evaluate(kind, booking);
  }
  return null;
};
