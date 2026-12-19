// One shape for a booking of any category, used by emails and reminders.
import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Movie from "../../movies/models/Movie.js";
import Seat from "../../movies/models/Seat.js";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import SportBooking from "../../sports/models/Booking.js";
import { getShowStartTime } from "../../movies/utils/show.utils.js";

const PROFILE_PATHS = {
  movie: "movies",
  event: "events",
  sport: "sports",
  gaming: "gaming",
};

export const istDate = (date) => date.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** "2026-12-16" -> "Wed, 16 Dec 2026". Anything else is returned unchanged. */
export const formatShowDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return String(value || "");
  return new Date(`${value}T00:00:00Z`).toLocaleDateString("en-IN", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
};

const joinParts = (...parts) => parts.filter(Boolean).join(", ");

const view = (booking, category, details) => ({
  bookingId: String(booking._id),
  userId: String(booking.userId),
  category,
  status: booking.status,
  ticketPath: `/profile/bookings/${PROFILE_PATHS[category]}/ticket/${booking._id}`,
  startsAt: getShowStartTime(details.date, details.time),
  ...details,
});

const findById = (model, id) => (mongoose.isValidObjectId(id) ? model.findById(id) : null);

const loadShowBooking = async (bookingId, category) => {
  const booking = await Booking.findById(bookingId).lean();
  if (!booking) return null;

  const kind =
    category || (["event", "gaming"].includes(booking.showType) ? booking.showType : "movie");
  let title;
  let venue;

  if (kind === "movie") {
    const [movie, cinema] = await Promise.all([
      findById(Movie, booking.itemId)?.select("name").lean(),
      Seat.findOne({ cinemaId: booking.cinemaId }).select("name").lean(),
    ]);
    title = movie?.name || "Movie";
    venue = cinema?.name || booking.cinemaId;
  } else {
    const model = kind === "event" ? Event : Gaming;
    const show = await findById(model, booking.itemId)?.select("title venue city").lean();
    title = show?.title || (kind === "event" ? "Event" : "Gaming");
    venue = joinParts(show?.venue, show?.city) || booking.cinemaId;
  }

  return view(booking, kind, {
    title,
    venue,
    date: booking.date,
    time: booking.slot,
    seats: booking.seatIds?.length ? booking.seatIds.join(", ") : "1 ticket",
    amount: booking.amount,
  });
};

const loadSportBooking = async (bookingId) => {
  const booking = await SportBooking.findById(bookingId).lean();
  if (!booking) return null;

  return view(booking, "sport", {
    title: booking.teams?.label || booking.league || "Sport match",
    venue: joinParts(booking.venue?.name, booking.venue?.city),
    date: booking.schedule?.date,
    time: booking.schedule?.time,
    seats: (booking.seatIds || []).join(", "),
    amount: booking.amount,
  });
};

/** `category` may be omitted when only the id is known. */
export const loadBookingView = async (bookingId, category) => {
  if (!mongoose.isValidObjectId(bookingId)) return null;
  if (category === "sport") return loadSportBooking(bookingId);
  if (category) return loadShowBooking(bookingId, category);

  return (
    (await loadShowBooking(bookingId)) ||
    (await loadSportBooking(bookingId))
  );
};
