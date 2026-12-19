// Sold-out ("a seat was freed") and movie release alerts.
import Booking from "../../movies/models/Booking.js";
import Movie from "../../movies/models/Movie.js";
import SportBooking from "../../sports/models/Booking.js";
import User from "../../user/model/User.js";
import ShowAlert from "../models/ShowAlert.js";
import { formatShowDate, loadBookingView } from "./booking-view.service.js";
import { notifyUser, sendAlertEmail } from "./message.service.js";

/** Claims the subscription, then notifies. Only the claimer sends. */
const deliver = async (alert, { type, title, message, rows, path, linkLabel }) => {
  const claimedAt = new Date();
  const claimed = await ShowAlert.findOneAndUpdate(
    { _id: alert._id, notifiedAt: null },
    { $set: { notifiedAt: claimedAt } }
  );
  if (!claimed) return;

  const user = await User.findById(alert.user).select("email").lean();
  if (!user) return;

  await notifyUser({
    userId: String(alert.user),
    type,
    title,
    message,
    dedupeKey: `${alert._id}:${claimedAt.getTime()}`,
    path,
  });
  await sendAlertEmail({
    to: user.email,
    subject: title,
    heading: title,
    intro: message,
    rows,
    linkLabel,
    path,
  });
};

const deliverAll = async (alerts, content) => {
  for (const alert of alerts) {
    try {
      await deliver(alert, content);
    } catch (error) {
      console.error(`Alert ${alert._id} failed:`, error);
    }
  }
};

// Which subscriptions does this cancelled booking free a seat for?
const freedShowFilter = async (bookingId, category) => {
  if (category === "sport") {
    const booking = await SportBooking.findById(bookingId).select("matchId").lean();
    return booking && { category, itemId: booking.matchId };
  }

  const booking = await Booking.findById(bookingId).select("itemId showId").lean();
  if (!booking) return null;
  if (category === "gaming") return { category, itemId: booking.itemId };
  if (category === "movie" && booking.showId) return { category, showId: booking.showId };
  return null;
};

export const notifySeatFreed = async ({ userId, bookingId, category }) => {
  const filter = await freedShowFilter(bookingId, category);
  if (!filter) return;

  const alerts = await ShowAlert.find({
    ...filter,
    type: "soldout",
    notifiedAt: null,
    user: { $ne: userId },
  }).lean();
  if (!alerts.length) return;

  const view = await loadBookingView(bookingId, category);
  if (!view || (view.startsAt && view.startsAt <= new Date())) return;

  const path = {
    movie: `/movies/${alerts[0].itemId}`,
    sport: `/sports/${alerts[0].itemId}`,
    gaming: `/gaming/${alerts[0].itemId}`,
  }[category];

  await deliverAll(alerts, {
    type: "seat_alert",
    title: "A seat just opened up",
    message: `A seat is available again for ${view.title} on ${formatShowDate(view.date)}, ${view.time}. It is first come, first served.`,
    rows: [
      ["Title", view.title],
      ["Venue", view.venue],
      ["Date", formatShowDate(view.date)],
      ["Time", view.time],
    ],
    path,
    linkLabel: "Book now",
  });
};

const LAUNCH_COPY = {
  sport: {
    title: "IPL 2027 fixtures are live",
    message: "Matches are now open for booking. Pick your match and choose your seats.",
    rows: [["Tournament", "IPL 2027"]],
    path: "/sports",
    linkLabel: "See fixtures",
  },
  movie: {
    title: "Movies are now live",
    message: "Movie booking is open. Pick a film and choose your seats.",
    rows: [["Section", "Movies"]],
    path: "/movies",
    linkLabel: "Browse movies",
  },
  gaming: {
    title: "Gaming is now live",
    message: "Gaming events are open for booking. Pick an event and grab your spot.",
    rows: [["Section", "Gaming"]],
    path: "/gaming",
    linkLabel: "Browse gaming",
  },
  event: {
    title: "Events are now live",
    message: "Events are open for booking. Pick an event and get your tickets.",
    rows: [["Section", "Events"]],
    path: "/events",
    linkLabel: "Browse events",
  },
};

/** A section was switched on: tell everyone who asked to be told. */
export const sendLaunchAlerts = async (category) => {
  const copy = LAUNCH_COPY[category];
  if (!copy) return;
  const pending = await ShowAlert.find({ type: "launch", category, notifiedAt: null }).lean();
  if (!pending.length) return;

  await deliverAll(pending, { type: "launch_alert", ...copy });
};

export const sendSportsLaunchAlerts = () => sendLaunchAlerts("sport");

export const sendReleaseAlerts = async (now = new Date()) => {
  const pending = await ShowAlert.find({ type: "release", notifiedAt: null }).lean();
  if (!pending.length) return;

  const released = await Movie.find({
    _id: { $in: pending.map((alert) => alert.itemId) },
    releaseDate: { $lte: now },
  })
    .select("name")
    .lean();

  for (const movie of released) {
    const itemId = String(movie._id);
    await deliverAll(
      pending.filter((alert) => alert.itemId === itemId),
      {
        type: "release_alert",
        title: `${movie.name} is out now`,
        message: `${movie.name} has released. Pick your show and book your seats.`,
        rows: [["Title", movie.name]],
        path: `/movies/${itemId}`,
        linkLabel: "Book tickets",
      }
    );
  }
};
