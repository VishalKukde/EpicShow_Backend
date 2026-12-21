import mongoose from "mongoose";
import QRCode from "qrcode";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import Movie from "../../movies/models/Movie.js";
import { createTicketToken, readTicketToken } from "../service/ticket-token.service.js";
import { findOwnTicket, findTicket } from "../service/ticket-status.service.js";
import Booking from "../../movies/models/Booking.js";
import SportBooking from "../../sports/models/Booking.js";
import { loadBookingView } from "../../alerts/services/booking-view.service.js";
import { findPass } from "../service/pass.service.js";

const verifyUrl = (req, token) =>
  `${req.protocol}://${req.get("host")}/tickets/verify/${token}`;

// GET /tickets/qr/:bookingId - owner only.
export const getTicketQr = async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    const { bookingId } = req.params;
    const ticket = mongoose.isValidObjectId(bookingId)
      ? await findOwnTicket(bookingId, String(req.user._id))
      : null;

    if (!ticket) {
      return res.status(404).json({ message: "Booking not found" });
    }

    if (!ticket.valid) {
      return res.json({ qr: null, reason: ticket.reason });
    }

    const token = createTicketToken(ticket.kind, ticket.booking._id);
    const qr = await QRCode.toDataURL(verifyUrl(req, token), {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 360,
    });

    return res.json({ qr });
  } catch (error) {
    console.error("Ticket QR error:", error);
    return res.status(500).json({ message: "Failed to create the ticket QR code" });
  }
};

const titleOf = async ({ kind, booking }) => {
  if (kind === "s") {
    const { label, teamA, teamB } = booking.teams || {};
    return label || [teamA, teamB].filter(Boolean).join(" vs ");
  }

  const Model = { movie: Movie, event: Event, gaming: Gaming }[booking.showType];
  if (!Model || !mongoose.isValidObjectId(booking.itemId)) return "";
  const item = await Model.findById(booking.itemId).select("name title").lean();
  return item?.name || item?.title || "";
};

// Only what gate staff need: nothing about the buyer, passengers or payment.
const staffView = async (ticket) => {
  const { kind, booking } = ticket;
  const base = {
    bookingId: String(booking._id),
    title: await titleOf(ticket),
    status: booking.status,
  };

  if (kind === "s") {
    return {
      ...base,
      category: "sport",
      venue: [booking.venue?.name, booking.venue?.city].filter(Boolean).join(", "),
      date: booking.schedule?.date,
      time: booking.schedule?.time,
      seats: booking.seatIds,
    };
  }

  return {
    ...base,
    category: booking.showType,
    venue: booking.cinemaId,
    date: booking.date,
    time: booking.slot,
    seats: booking.seatIds,
  };
};

// GET /tickets/verify/:token - admin only.
export const verifyTicket = async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    const parsed = readTicketToken(req.params.token);
    if (!parsed) {
      return res.status(400).json({ valid: false, reason: "Not a genuine EpicShow ticket" });
    }

    // A seat pass is checked against its booking, and names only its own seats.
    const pass = parsed.kind === "p" ? await findPass(parsed.bookingId) : null;
    if (parsed.kind === "p" && !pass) {
      return res.status(410).json({ valid: false, reason: "This seat pass was withdrawn" });
    }
    const ticket = await findTicket(pass?.kind || parsed.kind, pass?.bookingId || parsed.bookingId);
    if (!ticket) {
      return res.status(404).json({ valid: false, reason: "Booking not found" });
    }

    return res.json({
      valid: ticket.valid,
      reason: ticket.reason,
      ticket: { ...(await staffView(ticket)), ...(pass && { seats: pass.seats }) },
    });
  } catch (error) {
    console.error("Ticket verification error:", error);
    return res.status(500).json({ message: "Failed to verify the ticket" });
  }
};

// GET /tickets/upcoming - the signed-in user's tickets that are still good for entry, with their QR codes, so
// the app can keep a copy on the phone for use without a signal. Owner only.
export const getUpcomingTickets = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const userId = String(req.user._id);
    const [shows, sports] = await Promise.all([
      Booking.find({ userId, status: "paid" }).sort({ createdAt: -1 }).limit(30).select("_id showType").lean(),
      SportBooking.find({ userId, status: "paid" }).sort({ createdAt: -1 }).limit(15).select("_id").lean(),
    ]);
    const candidates = [
      ...shows.map((b) => ({ id: b._id, kind: "b", category: ["event", "gaming"].includes(b.showType) ? b.showType : "movie" })),
      ...sports.map((b) => ({ id: b._id, kind: "s", category: "sport" })),
    ];

    const tickets = [];
    for (const c of candidates) {
      const ticket = await findTicket(c.kind, c.id);
      if (!ticket?.valid) continue;
      const info = await loadBookingView(c.id, c.category);
      if (!info) continue;
      const qr = await QRCode.toDataURL(verifyUrl(req, createTicketToken(c.kind, c.id)), { errorCorrectionLevel: "M", margin: 2, width: 360 });
      tickets.push({
        bookingId: info.bookingId,
        category: info.category,
        title: info.title,
        venue: info.venue,
        date: info.date,
        time: info.time,
        seats: info.seats,
        startsAt: info.startsAt ? new Date(info.startsAt).toISOString() : null,
        qr,
      });
      if (tickets.length >= 20) break;
    }

    tickets.sort((a, b) => String(a.startsAt || "").localeCompare(String(b.startsAt || "")));
    return res.json({ tickets, savedAt: new Date().toISOString() });
  } catch (error) {
    console.error("Upcoming tickets error:", error);
    return res.status(500).json({ message: "Failed to load your tickets" });
  }
};
