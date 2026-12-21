import mongoose from "mongoose";
import TicketPass from "../models/TicketPass.js";

/** The seats a booking admits. A booking without seat codes is a single entry. */
export const seatsOf = (booking) => (booking.seatIds?.length ? booking.seatIds.map(String) : ["ENTRY"]);

/** Ticket category of each seat: ticket codes are issued category by category, in order. */
export const seatTiers = (booking) => {
  const keys = (booking.tickets || []).flatMap((t) => Array(t.quantity).fill(t.key));
  return new Map(seatsOf(booking).map((seat, i) => [seat, keys[i] || null]));
};

/** [{ name, quantity }] for some of a booking's seats. */
export const categoriesOf = (booking, seats) => {
  const tiers = seatTiers(booking);
  return (booking.tickets || [])
    .map((t) => ({ key: t.key, name: t.name, quantity: seats.filter((s) => tiers.get(s) === t.key).length }))
    .filter((t) => t.quantity);
};

export const activePasses = (bookingId) => TicketPass.find({ bookingId, revokedAt: null }).sort({ createdAt: 1 }).lean();

/** An active pass by id, or null. */
export const findPass = (id) => (mongoose.isValidObjectId(id) ? TicketPass.findOne({ _id: id, revokedAt: null }).lean() : null);

/** What the booking's own code still admits. */
export const unsharedSeats = (booking, passes) => {
  const shared = new Set(passes.flatMap((p) => p.seats));
  return seatsOf(booking).filter((s) => !shared.has(s));
};
