import mongoose from "mongoose";
import QRCode from "qrcode";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import Movie from "../../movies/models/Movie.js";
import { createTicketToken, readTicketToken } from "../service/ticket-token.service.js";
import { findOwnTicket, findTicket } from "../service/ticket-status.service.js";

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
  if (kind === "t") {
    const { trainName, trainNumber } = booking.trainId || {};
    return [trainName, trainNumber && `#${trainNumber}`].filter(Boolean).join(" ");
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

  if (kind === "t") {
    const train = booking.trainId || {};
    return {
      ...base,
      category: "train",
      pnr: booking.pnr,
      venue: [train.fromStation, train.toStation].filter(Boolean).join(" to "),
      date: booking.journeyDate?.toISOString().slice(0, 10),
      time: train.departureTime,
      seats: booking.seats,
      seatStatus: booking.seatStatus,
      waitlistNumbers: booking.waitlistNumbers,
    };
  }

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

    const ticket = await findTicket(parsed.kind, parsed.bookingId);
    if (!ticket) {
      return res.status(404).json({ valid: false, reason: "Booking not found" });
    }

    return res.json({
      valid: ticket.valid,
      reason: ticket.reason,
      ticket: await staffView(ticket),
    });
  } catch (error) {
    console.error("Ticket verification error:", error);
    return res.status(500).json({ message: "Failed to verify the ticket" });
  }
};
