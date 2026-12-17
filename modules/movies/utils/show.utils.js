import mongoose from "mongoose";

const DEFAULT_LOCK_TTL_SECONDS = 5 * 60;
const MIN_LOCK_TTL_SECONDS = 5 * 60;
const MAX_LOCK_TTL_SECONDS = 10 * 60;

const clampNumber = (value, min, max) => Math.min(Math.max(value, min), max);

const PREMIUM_ROWS = new Set(["H", "I", "J"]);

export const getSeatPrice = (rowLabel, basePrice) =>
  PREMIUM_ROWS.has(rowLabel) ? 320 : basePrice;

export const normalizeString = (value) =>
  typeof value === "string" ? value.trim() : "";

export const toIdString = (value) => (value ? String(value).trim() : "");

export const toObjectId = (value) => {
  const id = toIdString(value);
  if (!mongoose.isValidObjectId(id)) {
    return null;
  }

  return new mongoose.Types.ObjectId(id);
};

export const resolveSeatLockTtlSeconds = () => {
  const parsed = Number.parseInt(String(process.env.SEAT_LOCK_TTL_SECONDS || ""), 10);

  if (!Number.isFinite(parsed)) {
    return DEFAULT_LOCK_TTL_SECONDS;
  }

  return clampNumber(parsed, MIN_LOCK_TTL_SECONDS, MAX_LOCK_TTL_SECONDS);
};

// Show identity comes from client strings. Every variation of the same show
// (case, spacing, padding) has to collapse to one canonical value, otherwise it
// gets its own showId and all of its seats look free.
const SHOW_SLOT_PATTERN = /^(\d{1,2})\s*:\s*([0-5]\d)\s*(?:([ap])\s*\.?\s*m\s*\.?)?$/i;

/** Returns "hh:mm AM|PM" (the format the movie pages send), or "" if invalid. */
export const normalizeShowSlot = (value) => {
  const match = normalizeString(value).match(SHOW_SLOT_PATTERN);
  if (!match) {
    return "";
  }

  let hours = Number(match[1]);
  let meridiem = match[3] ? `${match[3].toUpperCase()}M` : "";

  if (meridiem) {
    if (hours < 1 || hours > 12) {
      return "";
    }
  } else {
    if (hours > 23) {
      return "";
    }
    meridiem = hours >= 12 ? "PM" : "AM";
    hours = hours % 12 || 12;
  }

  return `${String(hours).padStart(2, "0")}:${match[2]} ${meridiem}`;
};

/** Returns a real calendar date as "YYYY-MM-DD", or "" if invalid. */
export const normalizeShowDate = (value) => {
  const date = normalizeString(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return "";
  }

  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : "";
};

/** Movie/event ids are ObjectIds, which resolve in either letter case. */
export const normalizeItemId = (value) => {
  const id = toIdString(value);
  return /^[a-f\d]{24}$/i.test(id) ? id.toLowerCase() : "";
};

export const normalizeVenueId = (value) => {
  const id = normalizeString(value);
  return /[|:]/.test(id) ? "" : id;
};

/** Show start as a Date (shows are listed in IST), or null if unreadable. */
export const getShowStartTime = (showDate, showSlot) => {
  const date = normalizeShowDate(showDate);
  const slot = normalizeShowSlot(showSlot);
  if (!date || !slot) {
    return null;
  }

  const hours = (Number(slot.slice(0, 2)) % 12) + (slot.endsWith("PM") ? 12 : 0);
  return new Date(`${date}T${String(hours).padStart(2, "0")}:${slot.slice(3, 5)}:00+05:30`);
};

export const buildShowId = ({ itemId, cinemaId, showDate, showSlot }) => {
  const normalizedItemId = normalizeItemId(itemId);
  const normalizedCinemaId = normalizeVenueId(cinemaId);
  const normalizedShowDate = normalizeShowDate(showDate);
  const normalizedShowSlot = normalizeShowSlot(showSlot);

  if (!normalizedItemId || !normalizedCinemaId || !normalizedShowDate || !normalizedShowSlot) {
    return "";
  }

  return [
    normalizedItemId,
    normalizedCinemaId,
    normalizedShowDate,
    encodeURIComponent(normalizedShowSlot),
  ].join("|");
};

/**
 * Every showId under which seats of this show may already be stored. Event pages
 * send "06:30 pm", which older BookedSeat rows kept verbatim.
 */
export const getShowIdVariants = (showId) => {
  const parts = normalizeString(showId).split("|");
  if (parts.length !== 4) {
    return [showId];
  }

  const slot = normalizeShowSlot(decodeURIComponent(parts[3]));
  if (!slot) {
    return [showId];
  }

  const [time, meridiem] = slot.split(" ");
  const slots = [slot];
  for (const separator of [" ", "\u202f", "\u00a0"]) {
    slots.push(`${time}${separator}${meridiem}`, `${time}${separator}${meridiem.toLowerCase()}`);
  }

  return Array.from(
    new Set([
      showId,
      ...slots.map((value) => [...parts.slice(0, 3), encodeURIComponent(value)].join("|")),
    ])
  );
};

export const buildShowRoom = (showId) => `show:${showId}`;

export const buildSeatLockKey = (showId, seatId) =>
  `seat:${showId}:${normalizeString(seatId)}`;

export const buildShowSessionKey = (showId, userId) =>
  `seat_session:${showId}:${toIdString(userId)}`;

export const buildPaymentIdempotencyLockKey = (idempotencyKey) =>
  `payment:idempotency:${idempotencyKey}:lock`;

export const buildPaymentIdempotencyResultKey = (idempotencyKey) =>
  `payment:idempotency:${idempotencyKey}:result`;

export const parseSeatLockKey = (key) => {
  const normalizedKey = normalizeString(key);
  const match = normalizedKey.match(/^seat:([^:]+):([^:]+)$/);

  if (!match) {
    return null;
  }

  return {
    showId: match[1],
    seatId: match[2],
  };
};
