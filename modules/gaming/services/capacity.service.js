import Booking from "../../movies/models/Booking.js";
import Gaming from "../models/Gaming.js";
import { createHttpError } from "../../sports/services/booking-payment.service.js";

// Passes sold per item. Counted from paid bookings, so a cancellation frees its
// pass without any extra bookkeeping. A booking without seat ids is one pass.
export const getSoldPasses = async (itemIds, session = null) => {
  const rows = await Booking.aggregate([
    { $match: { showType: "gaming", status: "paid", itemId: { $in: itemIds } } },
    {
      $group: {
        _id: "$itemId",
        total: { $sum: { $max: [{ $size: { $ifNull: ["$seatIds", []] } }, 1] } },
      },
    },
  ]).session(session);

  return new Map(rows.map((row) => [String(row._id), row.total]));
};

export const seatsLeft = (item, sold) =>
  Math.max(Number(item.availableSeats || 0) - (sold.get(String(item._id)) || 0), 0);

export const assertGamingCapacity = async ({ itemId, quantity, session, lock = false }) => {
  // Writing to the item makes concurrent payments for it conflict and retry,
  // so two of them cannot both take the last pass.
  const item = lock
    ? await Gaming.findByIdAndUpdate(itemId, { $inc: { __v: 1 } }, { new: true, session })
    : await Gaming.findById(itemId).session(session);
  if (!item) throw createHttpError("Gaming show not found", 404);

  const sold = await getSoldPasses([String(item._id)], session);
  if (seatsLeft(item, sold) < quantity) {
    throw createHttpError("Sold out", 409);
  }
};
