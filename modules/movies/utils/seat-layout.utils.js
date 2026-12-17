// One shape for a cinema's seat layout, whether or not an admin has edited it.
// Layouts that were never edited keep the old on-screen rules: rows A-D have no
// seats at the ends, aisles follow columns 5 and 15, and rows H-J cost 320.
import { getSeatPrice, normalizeString } from "./show.utils.js";

const LEGACY_SHORT_ROWS = new Set(["A", "B", "C", "D"]);
const LEGACY_HIDDEN_INDEXES = new Set([0, 1, 9, 10, 18, 19]);
const LEGACY_AISLES = [4, 14];

export const effectiveLayout = (cinema) => {
  const customized = Boolean(cinema.customized);

  const rows = cinema.seats.map((row) => ({
    row: row.row,
    seats: row.seats
      .map((seat, index) => ({
        seatId: normalizeString(seat.seatId),
        number: Number(seat.number),
        price: customized ? Number(seat.price) : Number(getSeatPrice(row.row, seat.price)),
        col: customized ? Number(seat.col ?? index) : index,
        hidden:
          !customized && LEGACY_SHORT_ROWS.has(row.row) && LEGACY_HIDDEN_INDEXES.has(index),
      }))
      .filter((seat) => !seat.hidden)
      .map(({ hidden: _hidden, ...seat }) => seat)
      .sort((a, b) => a.col - b.col),
  }));

  const widestCol = Math.max(0, ...cinema.seats.map((row) => row.seats.length));

  return {
    columns: customized ? Number(cinema.columns) : widestCol,
    aisles: customized ? Array.from(cinema.aisles || []) : LEGACY_AISLES,
    rows,
  };
};
