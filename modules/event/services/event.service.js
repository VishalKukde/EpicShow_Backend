import crypto from "crypto";
import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Event from "../models/Event.js";
import { createHttpError } from "../../sports/services/booking-payment.service.js";
import { buildShowId, normalizeShowSlot, toIdString } from "../../movies/utils/show.utils.js";

const TIME_ZONE = "Asia/Kolkata";

// Older events were saved without a tier key, so the name stands in for it.
export const tierKey = (tier) =>
  tier.key || String(tier.name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** The date ("2026-05-02") and slot ("07:30 PM") a booking stores, in IST. */
export const eventSchedule = (event) => {
  const start = new Date(event.startDateTime);
  return {
    date: start.toLocaleDateString("en-CA", { timeZone: TIME_ZONE }),
    slot: normalizeShowSlot(
      start
        .toLocaleTimeString("en-US", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hour12: true })
        .replace(/\s/g, " ")
    ),
  };
};

export const venueLabel = (event) => [event.venue, event.city].filter(Boolean).join(", ");

export const isBookable = (event) => {
  const now = Date.now();
  return (
    event.status === "approved" &&
    event.bookingOpen !== false &&
    new Date(event.startDateTime).getTime() > now &&
    // Organizer listings may restrict when sales run; older events have neither.
    (!event.bookingOpensAt || new Date(event.bookingOpensAt).getTime() <= now) &&
    (!event.bookingClosesAt || new Date(event.bookingClosesAt).getTime() > now)
  );
};

/**
 * Tickets sold per event and tier, counted from paid bookings, so a cancellation
 * frees its tickets without any extra bookkeeping.
 * Map<eventId, { tiers: Map<key, sold>, tickets, revenue, bookings }>
 */
export const getSales = async (eventIds, session = null) => {
  const bookings = await Booking.find({
    showType: "event",
    status: "paid",
    itemId: { $in: eventIds.map(String) },
  })
    .select("itemId tickets seatIds amount")
    .session(session)
    .lean();

  const sales = new Map();
  for (const booking of bookings) {
    const id = String(booking.itemId);
    const entry = sales.get(id) || { tiers: new Map(), tickets: 0, revenue: 0, bookings: 0 };
    for (const line of booking.tickets || []) {
      entry.tiers.set(line.key, (entry.tiers.get(line.key) || 0) + line.quantity);
    }
    entry.tickets += Math.max(booking.seatIds?.length || 0, 1);
    entry.revenue += Number(booking.amount || 0);
    entry.bookings += 1;
    sales.set(id, entry);
  }
  return sales;
};

/** The event as the apps read it: live availability plus the derived fields. */
// Review notes and unapproved edits are for the organizer and admins only.
const INTERNAL_FIELDS = ["review", "reviewHistory", "pendingChanges", "cancellationRequest", "disabledBy"];

export const toEventView = (doc, sales) => {
  const event = { ...(typeof doc.toObject === "function" ? doc.toObject() : doc) };
  for (const field of INTERNAL_FIELDS) delete event[field];
  const sold = sales?.get(String(event._id));
  const ticketTypes = (event.ticketTypes || []).map((tier) => {
    const key = tierKey(tier);
    return {
      key,
      name: tier.name,
      description: tier.description || "",
      price: tier.price,
      totalSeats: tier.totalSeats,
      availableSeats: Math.max(tier.totalSeats - (sold?.tiers.get(key) || 0), 0),
    };
  });
  const prices = ticketTypes.map((tier) => tier.price);

  return {
    ...event,
    ...eventSchedule(event),
    ticketTypes,
    name: event.title,
    showType: "event",
    imageUrl: event.bannerImage || "",
    venueLabel: venueLabel(event),
    price: prices.length ? Math.min(...prices) : 0,
    totalSeats: ticketTypes.reduce((sum, tier) => sum + tier.totalSeats, 0),
    availableSeats: ticketTypes.reduce((sum, tier) => sum + tier.availableSeats, 0),
    bookable: isBookable(event),
  };
};

const ticketCode = (name) => {
  const prefix = String(name).toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 8) || "TKT";
  return `${prefix}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
};

/**
 * Turns the client's ticket choice into an order. Price, date, time and venue all
 * come from the stored event; only the tier and quantity are taken from the client.
 */
export const resolveEventOrder = async (body, session = null) => {
  const itemId = toIdString(body.itemId || body.eventId || body.movieId).toLowerCase();
  const event = mongoose.isValidObjectId(itemId)
    ? await Event.findById(itemId).session(session).lean()
    : null;
  if (!event || event.status !== "approved") throw createHttpError("Event not found", 404);
  if (!isBookable(event)) throw createHttpError("Booking is closed for this event", 409);

  const wanted = new Map();
  for (const line of Array.isArray(body.tickets) ? body.tickets : []) {
    const key = String(line?.key || "");
    const quantity = Number(line?.quantity);
    if (!key || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw createHttpError("Invalid ticket selection", 400);
    }
    wanted.set(key, (wanted.get(key) || 0) + quantity);
  }
  if (!wanted.size) throw createHttpError("Select at least one ticket", 400);

  const sold = (await getSales([itemId], session)).get(itemId);
  const tiers = new Map(event.ticketTypes.map((tier) => [tierKey(tier), tier]));
  const tickets = [];
  const seatIds = [];
  let subtotal = 0;

  for (const [key, quantity] of wanted) {
    const tier = tiers.get(key);
    if (!tier) throw createHttpError("That ticket type is no longer on sale", 409);
    const left = tier.totalSeats - (sold?.tiers.get(key) || 0);
    if (quantity > left) {
      throw createHttpError(left > 0 ? `Only ${left} ${tier.name} tickets left` : `${tier.name} is sold out`, 409);
    }
    tickets.push({ key, name: tier.name, price: tier.price, quantity });
    for (let i = 0; i < quantity; i += 1) seatIds.push(ticketCode(tier.name));
    subtotal += tier.price * quantity;
  }

  const cinemaId = venueLabel(event);
  const { date, slot } = eventSchedule(event);
  const showId = buildShowId({ itemId, cinemaId, showDate: date, showSlot: slot });

  return { show: { itemId, cinemaId, date, slot, showId }, seatIds, subtotal, tickets };
};

/** Run when a booking is being marked paid. */
export const assertEventCapacity = async ({ itemId, session, lock = false, booking }) => {
  // Writing to the event makes concurrent payments for it conflict and retry,
  // so two of them cannot both take the last ticket.
  const event = lock
    ? await Event.findByIdAndUpdate(itemId, { $inc: { __v: 1 } }, { new: true, session })
    : await Event.findById(itemId).session(session);
  if (!event) throw createHttpError("Event not found", 404);
  if (!booking) return;

  const sold = (await getSales([String(event._id)], session)).get(String(event._id));
  for (const line of booking.tickets || []) {
    const tier = event.ticketTypes.find((item) => tierKey(item) === line.key);
    if (!tier || tier.totalSeats - (sold?.tiers.get(line.key) || 0) < line.quantity) {
      throw createHttpError("Sold out", 409);
    }
  }
};
