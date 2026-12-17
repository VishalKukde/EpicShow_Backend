// Show and train reminders about 3 hours before start, and movie release alerts.
// Runs only when REMINDERS_ENABLED=ON.
import Booking from "../../movies/models/Booking.js";
import SportBooking from "../../sports/models/Booking.js";
import TrainBooking from "../../trains/models/TrainBooking.js";
import User from "../../user/model/User.js";
import { getShowStartTime } from "../../movies/utils/show.utils.js";
import ReminderLog from "../models/ReminderLog.js";
import { istDate, loadBookingView, trainJourneyDay } from "../services/booking-view.service.js";
import { bookingRows, notifyUser, sendAlertEmail } from "../services/message.service.js";
import { sendReleaseAlerts } from "../services/show-alert.service.js";

const LEAD_MS = 3 * 60 * 60 * 1000;
const RUN_EVERY_MS = 5 * 60 * 1000;

// Paid or confirmed bookings starting after `now` and within the lead time.
const findDueBookings = async (now) => {
  const horizon = new Date(now.getTime() + LEAD_MS);
  const dates = [...new Set([istDate(now), istDate(horizon)])];

  const [shows, sports, trains] = await Promise.all([
    Booking.find({ status: "paid", date: { $in: dates } })
      .select("date slot showType")
      .lean(),
    SportBooking.find({ status: "paid", "schedule.date": { $in: dates } })
      .select("schedule")
      .lean(),
    TrainBooking.find({
      status: "confirmed",
      journeyDate: {
        $gte: new Date(`${dates[0]}T00:00:00Z`),
        $lte: new Date(`${dates.at(-1)}T23:59:59Z`),
      },
    })
      .select("journeyDate trainId")
      .populate("trainId", "departureTime")
      .lean(),
  ]);

  return [
    ...shows.map((booking) => ({
      id: String(booking._id),
      category: ["event", "gaming"].includes(booking.showType) ? booking.showType : "movie",
      startsAt: getShowStartTime(booking.date, booking.slot),
    })),
    ...sports.map((booking) => ({
      id: String(booking._id),
      category: "sport",
      startsAt: getShowStartTime(booking.schedule?.date, booking.schedule?.time),
    })),
    ...trains.map((booking) => ({
      id: String(booking._id),
      category: "train",
      startsAt: getShowStartTime(
        trainJourneyDay(booking.journeyDate),
        booking.trainId?.departureTime
      ),
    })),
  ].filter((item) => item.startsAt && item.startsAt > now && item.startsAt <= horizon);
};

const remind = async ({ id, category }) => {
  const view = await loadBookingView(id, category);
  if (!view) return;

  const user = await User.findById(view.userId).select("name email preferences").lean();
  if (!user || user.preferences?.bookingReminders === false) return;

  try {
    await ReminderLog.create({ _id: id, category });
  } catch (error) {
    if (error?.code === 11000) return;
    throw error;
  }

  const isTrain = category === "train";
  const title = isTrain ? "Your train departs soon" : "Your show starts soon";
  const message = `${view.title} ${isTrain ? "departs" : "starts"} at ${view.time} today${view.venue ? ` (${view.venue})` : ""}.`;

  await notifyUser({
    userId: view.userId,
    type: "show_reminder",
    title,
    message,
    dedupeKey: `reminder:${id}`,
    path: view.ticketPath,
  });
  await sendAlertEmail({
    to: user.email,
    subject: `${title}: ${view.title}`,
    heading: title,
    // "today" can be wrong just before midnight; the table shows the date.
    intro: `Hello ${user.name}, this is a reminder for your upcoming booking.`,
    rows: bookingRows(view),
    linkLabel: "View ticket",
    path: view.ticketPath,
  });
};

export const sendDueReminders = async (now = new Date()) => {
  const due = await findDueBookings(now);
  if (!due.length) return;

  const sent = new Set(
    await ReminderLog.find({ _id: { $in: due.map((item) => item.id) } }).distinct("_id")
  );

  for (const item of due) {
    if (sent.has(item.id)) continue;
    try {
      await remind(item);
    } catch (error) {
      console.error(`Reminder for booking ${item.id} failed:`, error);
    }
  }
};

let intervalId = null;
let isRunning = false;

const run = async () => {
  if (isRunning) return;
  isRunning = true;
  try {
    await sendDueReminders();
    await sendReleaseAlerts();
  } catch (error) {
    console.error("Reminder job failed:", error);
  } finally {
    isRunning = false;
  }
};

export const startReminderJob = () => {
  if (process.env.REMINDERS_ENABLED !== "ON" || intervalId) return;
  run();
  intervalId = setInterval(run, RUN_EVERY_MS);
};
