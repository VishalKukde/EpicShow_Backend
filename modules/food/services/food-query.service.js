import mongoose from "mongoose";
import { toRupees } from "./food-order.service.js";

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()\\|[\]]/g, "\\$&");

export const parsePage = (query, defaultLimit = 20) => {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || defaultLimit, 1), 100);
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  return { page, limit, skip: (page - 1) * limit };
};

/** Date range on createdAt. Accepts YYYY-MM-DD; `to` is inclusive. Returns null when absent or invalid. */
export const parseRange = (query) => {
  const from = query.from ? new Date(`${query.from}T00:00:00.000+05:30`) : null;
  const to = query.to ? new Date(`${query.to}T23:59:59.999+05:30`) : null;
  const range = {};
  if (from && !Number.isNaN(from.getTime())) range.$gte = from;
  if (to && !Number.isNaN(to.getTime())) range.$lte = to;
  return Object.keys(range).length ? range : null;
};

export const todayRange = () => {
  const day = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  return {
    $gte: new Date(`${day}T00:00:00.000+05:30`),
    $lte: new Date(`${day}T23:59:59.999+05:30`),
  };
};

/**
 * Builds a FoodOrder filter from query params. `base` pins the scope (the
 * organization, for organizers) and is never overridden by the client.
 */
export const buildOrderFilter = (query, base = {}) => {
  const filter = { ...base };
  if (["pending", "ready", "completed", "cancelled"].includes(query.status)) filter.status = query.status;
  if (query.theatreId) filter.theatreId = String(query.theatreId);
  if (query.showId) filter.showId = String(query.showId);
  if (query.screen) filter.screenName = String(query.screen);
  if (query.organizationId && mongoose.isValidObjectId(query.organizationId) && !base.organizationId) {
    filter.organizationId = new mongoose.Types.ObjectId(query.organizationId);
  }
  const range = parseRange(query);
  if (range) filter.createdAt = range;

  const q = String(query.q || "").trim();
  if (q) {
    const or = [{ orderNo: new RegExp(`^${escapeRegex(q)}`, "i") }];
    if (mongoose.isValidObjectId(q)) or.push({ bookingId: new mongoose.Types.ObjectId(q) });
    filter.$or = or;
  }
  return filter;
};

/* CSV: cells that start with a formula character are neutralised for spreadsheet apps. */
const cell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const ordersToCsv = (orders) => {
  const header = ["Order", "Booking", "Theatre", "Screen", "Movie", "Show start", "Customer", "Items", "Total (INR)", "Status", "Created", "Ready", "Completed"];
  const rows = orders.map((order) => [
    order.orderNo,
    order.bookingId,
    order.theatreId,
    order.screenName,
    order.movieTitle,
    order.showStartsAt ? new Date(order.showStartsAt).toISOString() : "",
    order.customerName,
    (order.items || []).map((line) => `${line.name} x${line.qty}`).join("; "),
    toRupees(order.totalAmount).toFixed(2),
    order.status,
    order.createdAt ? new Date(order.createdAt).toISOString() : "",
    order.readyAt ? new Date(order.readyAt).toISOString() : "",
    order.completedAt ? new Date(order.completedAt).toISOString() : "",
  ]);
  return [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
};

export const MAX_EXPORT_ROWS = 10000;
