import mongoose from "mongoose";
import QRCode from "qrcode";
import TicketPass from "../models/TicketPass.js";
import CheckIn from "../../organizer/models/CheckIn.js";
import User from "../../user/model/User.js";
import { createTicketToken, readTicketToken } from "../service/ticket-token.service.js";
import { findOwnTicket, findTicket } from "../service/ticket-status.service.js";
import { activePasses, findPass, seatsOf, unsharedSeats } from "../service/pass.service.js";
import { loadBookingView } from "../../alerts/services/booking-view.service.js";

const fail = (res, status, message) => res.status(status).json({ message });

const handle = (label, fn) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    return await fn(req, res);
  } catch (error) {
    if (error?.code === 11000) return fail(res, 409, "One of those seats was just shared. Reload and try again.");
    console.error(`${label} error:`, error);
    return fail(res, 500, "Something went wrong with the ticket pass");
  }
};

const ownTicket = (req, bookingId) =>
  mongoose.isValidObjectId(bookingId) ? findOwnTicket(bookingId, String(req.user._id)) : null;

/** Seats already let in at the door. An old record without a seat list means the whole booking went in. */
const usedSeats = async (booking) => {
  const record = await CheckIn.findOne({ bookingId: booking._id }).select("seatsIn").lean();
  if (!record) return new Set();
  return new Set(record.seatsIn?.length ? record.seatsIn : seatsOf(booking));
};

const summary = async (booking) => {
  const [passes, used] = await Promise.all([activePasses(booking._id), usedSeats(booking)]);
  return {
    seats: seatsOf(booking),
    mine: unsharedSeats(booking, passes),
    used: [...used],
    passes: passes.map((p) => ({
      id: String(p._id),
      name: p.name,
      seats: p.seats,
      used: p.seats.some((s) => used.has(s)),
      token: createTicketToken("p", p._id),
    })),
  };
};

// GET /tickets/passes/:bookingId - owner only.
export const listPasses = handle("List passes", async (req, res) => {
  const ticket = await ownTicket(req, req.params.bookingId);
  if (!ticket) return fail(res, 404, "Booking not found");
  return res.json({ ...(await summary(ticket.booking)), valid: ticket.valid, reason: ticket.reason });
});

// POST /tickets/passes { bookingId, seats, name } - owner only.
export const createPass = handle("Create pass", async (req, res) => {
  const ticket = await ownTicket(req, req.body?.bookingId);
  if (!ticket) return fail(res, 404, "Booking not found");
  if (!ticket.valid) return fail(res, 409, ticket.reason);

  const { booking, kind } = ticket;
  const seats = [...new Set((Array.isArray(req.body.seats) ? req.body.seats : []).map(String))];
  const [passes, used] = await Promise.all([activePasses(booking._id), usedSeats(booking)]);
  const mine = unsharedSeats(booking, passes);

  if (!seats.length) return fail(res, 400, "Pick at least one seat");
  if (seats.some((s) => !mine.includes(s))) return fail(res, 409, "Some of those seats are not yours to share");
  if (seats.some((s) => used.has(s))) return fail(res, 409, "Those seats have already been used for entry");
  if (seats.length >= mine.length) return fail(res, 409, "Keep at least one seat on your own ticket");

  // The unique index has to exist before two quick requests can be told apart.
  await TicketPass.init();
  await TicketPass.create({
    bookingId: booking._id,
    kind,
    userId: String(req.user._id),
    seats,
    name: String(req.body.name || "").trim().slice(0, 40),
  });
  return res.status(201).json(await summary(booking));
});

// DELETE /tickets/passes/:passId - owner only. The seats go back to the booking's own code.
export const revokePass = handle("Revoke pass", async (req, res) => {
  const pass = await findPass(req.params.passId);
  const ticket = pass && pass.userId === String(req.user._id) ? await findTicket(pass.kind, pass.bookingId) : null;
  if (!ticket) return fail(res, 404, "Pass not found");

  const used = await usedSeats(ticket.booking);
  if (pass.seats.some((s) => used.has(s))) return fail(res, 409, "Your friend has already entered with this pass");

  await TicketPass.updateOne({ _id: pass._id }, { $set: { revokedAt: new Date() } });
  return res.json(await summary(ticket.booking));
});

// GET /tickets/pass/:token - public: the signed link is the permission. Shows nothing about payment or the buyer
// beyond a first name, so the friend knows who sent it.
export const viewPass = handle("View pass", async (req, res) => {
  const parsed = readTicketToken(req.params.token);
  if (!parsed || parsed.kind !== "p") return fail(res, 404, "This pass link is not valid");

  const pass = await findPass(parsed.bookingId);
  if (!pass) return fail(res, 410, "This pass was withdrawn by the person who sent it");

  const ticket = await findTicket(pass.kind, pass.bookingId);
  const info = ticket && (await loadBookingView(pass.bookingId, pass.kind === "s" ? "sport" : undefined));
  if (!info) return fail(res, 404, "Booking not found");

  const used = await usedSeats(ticket.booking);
  const entered = pass.seats.some((s) => used.has(s));
  const sender = mongoose.isValidObjectId(pass.userId) ? await User.findById(pass.userId).select("name").lean() : null;
  const qr = ticket.valid && !entered
    ? await QRCode.toDataURL(`${req.protocol}://${req.get("host")}/tickets/verify/${req.params.token}`, { errorCorrectionLevel: "M", margin: 2, width: 360 })
    : null;

  return res.json({
    title: info.title,
    venue: info.venue,
    date: info.date,
    time: info.time,
    startsAt: info.startsAt ? new Date(info.startsAt).toISOString() : null,
    seats: pass.seats.filter((s) => s !== "ENTRY"),
    name: pass.name,
    from: String(sender?.name || "").split(" ")[0],
    qr,
    reason: entered ? "Already used for entry" : ticket.reason,
  });
});
