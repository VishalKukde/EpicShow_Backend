// Booking cancellation help for the chat. This only reads. The cancel itself is done by
// PATCH /cancel/:id when the person presses the button, never by the language model.
import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import Movie from "../../movies/models/Movie.js";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import SportBooking from "../../sports/models/Booking.js";
import CheckIn from "../../organizer/models/CheckIn.js";
import { getShowStartTime } from "../../movies/utils/show.utils.js";
import { showStartsAtIST } from "../../sports/services/booking-payment.service.js";

const MAX_CARDS = 5;
const TITLE_MODELS = { movie: Movie, event: Event, gaming: Gaming };
const FALLBACK_TITLES = { movie: "Movie ticket", event: "Event ticket", gaming: "Gaming pass" };

/** True when the person is asking to cancel a booking, not asking about the rules. */
export function wantsToCancel(message = "") {
  const text = String(message).toLowerCase().trim();
  if (!/\bcancel(l?ing)?\b/.test(text)) return false;
  if (/\b(subscription|membership|plan|pro|policy|policies|rules?|terms|charges?|fees?)\b/.test(text)) return false;
  const aboutOwn = /\b(my|this|that|the|a|an)\b[\w\s:'-]{0,30}\b(booking|ticket|tickets|reservation|seat|seats|pass|show)\b/.test(text);
  // "How does cancellation work" is a question; "how do I cancel my ticket" wants help with one.
  if (/^(how|what|why|when|is|are|does|if)\b/.test(text)) return aboutOwn && /\bmy\b/.test(text);
  return true;
}

const categoryOf = (booking) => (["event", "gaming"].includes(booking.showType) ? booking.showType : "movie");

const titleOf = async (booking) => {
  const category = categoryOf(booking);
  if (!mongoose.isValidObjectId(booking.itemId)) return FALLBACK_TITLES[category];
  const doc = await TITLE_MODELS[category].findById(booking.itemId).select("title name").lean();
  return doc?.title || doc?.name || FALLBACK_TITLES[category];
};

// Events and gaming store a code per pass, which means nothing to the buyer: show the count.
const seatLabel = (booking, category) => {
  const count = booking.seatIds?.length || 0;
  if (!count) return "";
  if (category === "event" || category === "gaming") return `${count} ${count === 1 ? "ticket" : "tickets"}`;
  return `Seats ${booking.seatIds.join(", ")}`;
};

// The same conditions the two cancel handlers apply.
async function describe(booking, sport) {
  const date = sport ? booking.schedule?.date : booking.date;
  const time = sport ? booking.schedule?.time : booking.slot;
  const startsAt = sport ? showStartsAtIST(date, time) : getShowStartTime(date, time);
  const payment = await Payment.findOne({ bookingId: booking._id, status: "success" }).select("amount").lean();

  let reason = "";
  if (booking.status === "cancelled") reason = "This booking is already cancelled.";
  else if (booking.status !== "paid") reason = "Only a confirmed, paid booking can be cancelled.";
  else if (sport ? startsAt && startsAt.getTime() < Date.now() : !startsAt || startsAt <= new Date()) reason = "The show has already started.";
  else if (await CheckIn.exists({ bookingId: booking._id })) reason = "This ticket has already been scanned at the entry, so it cannot be cancelled.";
  else if (!payment) reason = "No payment was found for this booking. Please contact support.";

  return {
    id: String(booking._id),
    category: sport ? "sport" : categoryOf(booking),
    title: sport ? booking.teams?.label || `${booking.teams?.teamA} vs ${booking.teams?.teamB}` : await titleOf(booking),
    date: date || "",
    time: time || "",
    seats: seatLabel(booking, sport ? "sport" : categoryOf(booking)),
    amount: payment?.amount ?? booking.amount ?? 0,
    status: booking.status,
    startsAt: startsAt?.getTime() ?? Number.MAX_SAFE_INTEGER,
    cancellable: !reason,
    reason,
  };
}

/** One booking of this user, with whether it can be cancelled now. Null when it is not theirs. */
export async function getCancelPreview(userId, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) return null;
  const query = { _id: bookingId, userId: String(userId) };
  const sport = await SportBooking.findOne(query).lean();
  if (sport) return describe(sport, true);
  const booking = await Booking.findOne(query).lean();
  return booking ? describe(booking, false) : null;
}

/** Upcoming bookings that can be cancelled, soonest first; narrowed to a title named in the message. */
export async function listCancellable(userId, message = "") {
  const query = { userId: String(userId), status: "paid" };
  const [bookings, sports] = await Promise.all([
    Booking.find(query).sort({ createdAt: -1 }).limit(40).lean(),
    SportBooking.find(query).sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  const all = await Promise.all([
    ...bookings.map((booking) => describe(booking, false)),
    ...sports.map((booking) => describe(booking, true)),
  ]);
  const open = all.filter((item) => item.cancellable).sort((a, b) => a.startsAt - b.startsAt);

  const ignore = new Set(["cancel", "booking", "ticket", "tickets", "movie", "event", "show", "the", "for", "please", "want", "reservation"]);
  const words = String(message).toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((word) => !ignore.has(word)) ?? [];
  const named = open.filter((item) => {
    const title = item.title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    return words.some((word) => title.includes(word));
  });
  const matches = named.length ? named : open;

  return { total: matches.length, bookings: matches.slice(0, MAX_CARDS) };
}

/** The chat reply for a cancel request. Cards carry only the id; the app loads the live details. */
export async function cancelHelpReply(userId, message) {
  if (!userId) return "Please [log in](/login) first, then ask me again and I will show the bookings you can cancel.";

  const { total, bookings } = await listCancellable(userId, message);
  if (!total) return "You have no upcoming paid bookings that can be cancelled. Shows that have already started cannot be cancelled.";

  const intro = total === 1
    ? "Here is the booking you can cancel. Nothing happens until you confirm."
    : `Choose the booking to cancel. Nothing happens until you confirm.${total > bookings.length ? ` Showing the next ${bookings.length} of ${total}; the rest are in [My Bookings](/profile/bookings/movies).` : ""}`;
  return `${intro}\n\n${bookings.map((booking) => `:::cancel-card\nid: ${booking.id}\n:::`).join("\n")}`;
}
