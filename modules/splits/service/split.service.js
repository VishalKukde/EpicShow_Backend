import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Movie from "../../movies/models/Movie.js";
import Payment from "../../movies/models/Payment.js";
import { getShowStartTime } from "../../movies/utils/show.utils.js";
import SportBooking from "../../sports/models/Booking.js";
import { showStartsAtIST } from "../../sports/services/booking-payment.service.js";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import TrainBooking from "../../trains/models/TrainBooking.js";
import Train from "../../trains/models/Train.js";
import { parseShowDateTime } from "../../../utils/Helper.js";

/**
 * The state of a booking of any category, or null.
 *
 * `live` means the organiser's money is still with us: the booking was not
 * cancelled and its payment was not refunded. A show that has already started
 * stays live, so friends can still settle up afterwards.
 */
export const findSplitBooking = async (bookingId, session = null) => {
  if (!mongoose.isValidObjectId(bookingId)) return null;

  let booking = await Booking.findById(bookingId).session(session).lean();
  let type = booking?.showType || "movie";
  let startsAt = null;
  let paidStatuses = ["paid", "expired"];

  if (booking) {
    startsAt = getShowStartTime(booking.date, booking.slot);
  } else if ((booking = await SportBooking.findById(bookingId).session(session).lean())) {
    type = "sport";
    const { date, time } = booking.schedule || {};
    startsAt = showStartsAtIST(date, time) || parseShowDateTime(date, time);
  } else if ((booking = await TrainBooking.findById(bookingId).session(session).lean())) {
    type = "train";
    paidStatuses = ["confirmed"];
    const train = await Train.findById(booking.trainId)
      .select("departureTime")
      .session(session)
      .lean();
    const journeyDate = booking.journeyDate?.toISOString().slice(0, 10);
    startsAt = showStartsAtIST(journeyDate, train?.departureTime);
  } else {
    return null;
  }

  // An admin refund changes only the payment, so both have to be checked.
  const payment = await Payment.findOne({ bookingId: booking._id, status: "success" })
    .session(session)
    .lean();
  const live = paidStatuses.includes(booking.status) && Boolean(payment);
  const seats = type === "train" ? booking.seats : booking.seatIds;

  return {
    booking,
    type,
    ownerId: String(booking.userId),
    seatCount: seats?.length || 0,
    paidPaise: payment ? Math.round(payment.amount * 100) : 0,
    live,
    upcoming:
      live &&
      booking.status !== "expired" &&
      Boolean(startsAt) &&
      startsAt.getTime() > Date.now(),
  };
};

/** Name and date of the booking, as shown to the invited friends. */
export const describeSplitBooking = async ({ booking, type }) => {
  if (type === "sport") {
    const { teams, league, schedule } = booking;
    return {
      title: teams?.label || (teams ? `${teams.teamA} vs ${teams.teamB}` : league),
      when: [schedule?.date, schedule?.time].filter(Boolean).join(", "),
    };
  }

  if (type === "train") {
    const train = await Train.findById(booking.trainId)
      .select("trainName departureTime")
      .lean();
    return {
      title: train?.trainName || "Train journey",
      when: [booking.journeyDate?.toISOString().slice(0, 10), train?.departureTime]
        .filter(Boolean)
        .join(", "),
    };
  }

  const Model = type === "event" ? Event : type === "gaming" ? Gaming : Movie;
  const item = mongoose.isValidObjectId(booking.itemId)
    ? await Model.findById(booking.itemId).select("name title").lean()
    : null;

  return {
    title: item?.name || item?.title || "Booking",
    when: [booking.date, booking.slot].filter(Boolean).join(", "),
  };
};
