import Seat from "../../movies/models/Seat.js";
import BookedSeat from "../../movies/models/BookedSeat.js";
import { effectiveLayout } from "../../movies/utils/seat-layout.utils.js";
import { toIdString } from "../../movies/utils/show.utils.js";

const MAX_ROWS = 30;
const MAX_COLUMNS = 40;
const MAX_SEATS = 1000;
const MAX_PRICE = 100000;
const ROW_LABEL = /^[A-Z]{1,2}$/;

function requireAdmin(req, res) {
  if (req.user?.role !== "admin") {
    res.status(403).json({ success: false, message: "Admin access required" });
    return false;
  }
  return true;
}

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** Seats sold for today's and future shows. These cannot be removed. */
const getUpcomingBookedSeatIds = async (cinemaId) => {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return BookedSeat.distinct("seatId", { cinemaId, showDate: { $gte: today } });
};

const toPayload = async (cinema) => ({
  id: toIdString(cinema._id),
  name: cinema.name,
  cinemaId: cinema.cinemaId,
  ...effectiveLayout(cinema),
  bookedSeatIds: await getUpcomingBookedSeatIds(cinema.cinemaId),
});

const isInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

// Never trust the editor: rebuild the document from validated values only.
const buildLayout = ({ columns, aisles, rows } = {}) => {
  if (!isInt(columns, 1, MAX_COLUMNS)) throw badRequest(`Columns must be 1 to ${MAX_COLUMNS}`);
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_ROWS) {
    throw badRequest(`A layout needs 1 to ${MAX_ROWS} rows`);
  }

  const labels = new Set();
  let total = 0;

  const seats = rows.map((row) => {
    const label = String(row?.row || "");
    if (!ROW_LABEL.test(label) || labels.has(label)) throw badRequest(`Invalid row "${label}"`);
    labels.add(label);

    const cols = new Set();
    const numbers = new Set();
    const list = Array.isArray(row.seats) ? row.seats : [];
    total += list.length;

    return {
      row: label,
      seats: list.map((seat) => {
        const { number, col, price } = seat || {};
        if (!isInt(number, 1, 999) || numbers.has(number)) {
          throw badRequest(`Row ${label} has an invalid or repeated seat number`);
        }
        if (!isInt(col, 0, columns - 1) || cols.has(col)) {
          throw badRequest(`Row ${label} has an invalid or repeated position`);
        }
        if (!isInt(price, 1, MAX_PRICE)) {
          throw badRequest(`Seat ${label}${number} needs a whole price from 1 to ${MAX_PRICE}`);
        }
        numbers.add(number);
        cols.add(col);
        return { seatId: `${label}${number}`, number: String(number), price, col };
      }),
    };
  });

  if (total < 1 || total > MAX_SEATS) throw badRequest(`A layout needs 1 to ${MAX_SEATS} seats`);

  return {
    columns,
    aisles: Array.from(new Set(Array.isArray(aisles) ? aisles : []))
      .filter((col) => isInt(col, 0, columns - 2))
      .sort((a, b) => a - b),
    seats,
  };
};

export const getVenueLayouts = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const cinemas = await Seat.find({}).sort({ name: 1 }).lean();
    res.json({ success: true, data: await Promise.all(cinemas.map(toPayload)) });
  } catch (error) {
    console.error("getVenueLayouts error:", error);
    res.status(500).json({ success: false, message: "Failed to load seat layouts" });
  }
};

export const updateVenueLayout = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const cinema = await Seat.findOne({ cinemaId: String(req.params.cinemaId) });
    if (!cinema) return res.status(404).json({ success: false, message: "Cinema not found" });

    const layout = buildLayout(req.body);
    const kept = new Set(layout.seats.flatMap((row) => row.seats.map((seat) => seat.seatId)));
    const removedButBooked = (await getUpcomingBookedSeatIds(cinema.cinemaId)).filter(
      (seatId) => !kept.has(seatId)
    );

    if (removedButBooked.length) {
      return res.status(409).json({
        success: false,
        message: `These seats are booked for upcoming shows and cannot be removed: ${removedButBooked.join(", ")}`,
      });
    }

    cinema.set({ ...layout, customized: true });
    await cinema.save();

    res.json({ success: true, data: await toPayload(cinema.toObject()) });
  } catch (error) {
    if (!error.statusCode) console.error("updateVenueLayout error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Failed to save the seat layout",
    });
  }
};
