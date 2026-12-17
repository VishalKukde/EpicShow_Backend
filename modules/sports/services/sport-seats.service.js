// Stadium seat pricing and availability. The stand layout mirrors the frontend
// page app/sports/[id]/seat-layout/page.tsx.
import BookedSeat from "../../movies/models/BookedSeat.js";
import {
  acquireSeatLock,
  getSeatLockOwners,
  releaseSeatLocks,
} from "../../movies/services/seat-lock.service.js";
import { buildShowId, normalizeString, toIdString } from "../../movies/utils/show.utils.js";
import SportBooking from "../models/Booking.js";
import { createHttpError } from "./booking-payment.service.js";

const STAND_TIERS = {
  A: "premium",
  B: "vip",
  C: "standard",
  D: "standard",
  E: "premium",
  F: "vip",
  G: "standard",
  H: "standard",
};
const DEFAULT_PRICES = { standard: 320, premium: 420, vip: 520 };
// Stand letter, row A-D, seat 1-20.
const SEAT_ID_PATTERN = /^([A-H])[A-D]([1-9]|1\d|20)$/;

export const normalizeSportSeatIds = (seatIds) =>
  Array.from(
    new Set((Array.isArray(seatIds) ? seatIds : []).map(normalizeString).filter(Boolean))
  );

export const priceSportSeats = (sport, seatIds) =>
  seatIds.reduce((total, seatId) => {
    const match = SEAT_ID_PATTERN.exec(seatId);
    if (!match) throw createHttpError(`Invalid seat ${seatId}`, 400);

    const tier = STAND_TIERS[match[1]];
    return total + Number(sport.prices?.[tier] ?? DEFAULT_PRICES[tier]);
  }, 0);

export const sportShowId = ({ matchId, venueId, date, time }) =>
  buildShowId({ itemId: matchId, cinemaId: venueId, showDate: date, showSlot: time });

export const bookingShowId = (booking) =>
  sportShowId({
    matchId: booking.matchId,
    venueId: booking.venue?.id,
    date: booking.schedule?.date,
    time: booking.schedule?.time,
  });

export const getSoldSportSeatIds = async ({ showId, matchId, session = null }) => {
  // Bookings paid before seats were recorded have no BookedSeat rows.
  const booked = await BookedSeat.find({ showId }).select("seatId").session(session).lean();
  const paid = await SportBooking.find({ matchId, status: "paid" })
    .select("seatIds")
    .session(session)
    .lean();

  return new Set([
    ...booked.map((seat) => seat.seatId),
    ...paid.flatMap((booking) => booking.seatIds || []),
  ]);
};

export const assertSportSeatsNotSold = async ({ showId, matchId, seatIds, session = null }) => {
  const sold = await getSoldSportSeatIds({ showId, matchId, session });
  if (seatIds.some((seatId) => sold.has(seatId))) {
    throw createHttpError("Seat no longer available", 409);
  }
};

export const getLockedSportSeatIds = async ({ showId, seatIds, userId }) => {
  const owners = await getSeatLockOwners({ showId, seatIds });
  const ownId = toIdString(userId);
  return seatIds.filter((seatId) => {
    const owner = owners.get(seatId);
    return owner && owner !== ownId;
  });
};

export const holdSportSeats = async ({ showId, seatIds, userId, membership }) => {
  const acquired = [];

  for (const seatId of seatIds) {
    const lock = await acquireSeatLock({ showId, seatId, userId, membership });

    if (!lock.acquired) {
      await releaseSeatLocks({ showId, seatIds: acquired, userId });
      throw createHttpError("Seat already locked or booked", 409);
    }

    acquired.push(seatId);
  }
};

export const allSportSeatIds = () =>
  Object.keys(STAND_TIERS).flatMap((stand) =>
    ["A", "B", "C", "D"].flatMap((row) =>
      Array.from({ length: 20 }, (_, index) => `${stand}${row}${index + 1}`)
    )
  );
