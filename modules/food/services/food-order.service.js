import mongoose from "mongoose";
import FoodItem from "../models/FoodItem.js";
import FoodOrder, { NEXT_STATUS } from "../models/FoodOrder.js";
import Counter from "../../organizer/models/Counter.js";
import Seat from "../../movies/models/Seat.js";
import Booking from "../../movies/models/Booking.js";
import Movie from "../../movies/models/Movie.js";
import User from "../../user/model/User.js";
import { getShowStartTime } from "../../movies/utils/show.utils.js";
import { notifyUser } from "../../alerts/services/message.service.js";
import { notifyOrganization } from "../../organizer/services/notify.js";
import { getFoodSettings } from "./food-settings.service.js";
import { emitFoodNew, emitFoodStatus } from "../socket/food.socket.js";

export const httpError = (message, statusCode = 400, extra = {}) =>
  Object.assign(new Error(message), { statusCode, ...extra });

const COUNTER_ID = "food_order";
const ORDER_NO_START = 1000;

export const toRupees = (paise) => Number((Number(paise || 0) / 100).toFixed(2));
export const toPaise = (rupees) => Math.round(Number(rupees || 0) * 100);

/* ------------------------------------------------------------------ */
/* Menu + pricing                                                      */
/* ------------------------------------------------------------------ */

/** Theatre-level gate: global switch and the per-theatre switch. Returns the cinema. */
export const loadFoodTheatre = async (cinemaId, session = null) => {
  const settings = await getFoodSettings();
  if (!settings.enabled) throw httpError("Food ordering is currently unavailable", 409);

  const cinema = await Seat.findOne({ cinemaId: String(cinemaId) }).session(session);
  if (!cinema) throw httpError("Theatre not found", 404);
  if (cinema.foodEnabled === false) throw httpError("Food ordering is not available at this theatre", 409);
  return cinema;
};

const normalizeSelection = (food, settings) => {
  if (food === undefined || food === null) return [];
  if (!Array.isArray(food)) throw httpError("Invalid food selection", 400);

  // The same item sent twice is one line.
  const merged = new Map();
  for (const row of food) {
    const itemId = String(row?.itemId || row?.foodItemId || "");
    const qty = Number(row?.qty ?? row?.quantity);
    if (!mongoose.isValidObjectId(itemId)) throw httpError("Invalid food item", 400);
    if (!Number.isInteger(qty) || qty < 1) throw httpError("Food quantity must be a whole number of at least 1", 400);
    merged.set(itemId, (merged.get(itemId) || 0) + qty);
  }

  let total = 0;
  for (const [, qty] of merged) {
    if (qty > settings.maxQtyPerItem) {
      throw httpError(`You can order at most ${settings.maxQtyPerItem} of one item`, 400);
    }
    total += qty;
  }
  if (total > settings.maxItemsPerOrder) {
    throw httpError(`You can order at most ${settings.maxItemsPerOrder} food items per booking`, 400);
  }
  return [...merged].map(([itemId, qty]) => ({ itemId, qty }));
};

/**
 * Prices the selection from the database. Prices sent by the browser are never read.
 * Returns null for an empty selection, which means "no food".
 */
export const priceFoodSelection = async ({ cinemaId, food, session = null }) => {
  const settings = await getFoodSettings();
  const selection = normalizeSelection(food, settings);
  if (selection.length === 0) return null;

  await loadFoodTheatre(cinemaId, session);

  const items = await FoodItem.find({
    _id: { $in: selection.map((row) => row.itemId) },
    theatreId: String(cinemaId),
    isDeleted: false,
    isAvailable: true,
  }).session(session);
  const byId = new Map(items.map((item) => [String(item._id), item]));

  const lines = selection.map(({ itemId, qty }) => {
    const item = byId.get(itemId);
    if (!item) throw httpError("An item in your food order is no longer available", 409);
    if (item.stock !== null && item.stock < qty) {
      throw httpError(`${item.name} is sold out`, 409, { soldOutItemId: itemId });
    }
    return { foodItemId: item._id, name: item.name, price: item.price, qty };
  });

  const totalPaise = lines.reduce((sum, line) => sum + line.price * line.qty, 0);
  return { lines, totalPaise, totalRupees: toRupees(totalPaise) };
};

/* ------------------------------------------------------------------ */
/* Stock                                                               */
/* ------------------------------------------------------------------ */

/**
 * Takes the stock for a checkout. Atomic per item (`stock >= qty`), so two buyers
 * of the last portion cannot both win. Call inside the booking transaction: if
 * anything later fails, the transaction rolls the stock back too.
 */
export const reserveFoodStock = async (lines, session) => {
  for (const line of lines) {
    const limited = await FoodItem.findOneAndUpdate(
      {
        _id: line.foodItemId,
        isDeleted: false,
        isAvailable: true,
        stock: { $type: "number", $gte: line.qty },
      },
      { $inc: { stock: -line.qty } },
      { session }
    );
    if (limited) continue;

    // Not a limited item with enough stock: it is fine only if the stock is unlimited.
    const unlimited = await FoodItem.exists({
      _id: line.foodItemId,
      isDeleted: false,
      isAvailable: true,
      stock: null,
    }).session(session);
    if (!unlimited) throw httpError(`${line.name} is sold out`, 409, { soldOutItemId: String(line.foodItemId) });
  }
};

const giveBackStock = async (lines, session) => {
  for (const line of lines) {
    // Unlimited items (stock null) are left alone.
    await FoodItem.updateOne(
      { _id: line.foodItemId, stock: { $type: "number" } },
      { $inc: { stock: line.qty } },
      { session }
    );
  }
};

/**
 * Gives a booking's reserved stock back. The state flip is the guard, so calling
 * this from payment failure, expiry and cancellation can never return stock twice.
 */
export const releaseFoodStockForBooking = async (bookingId, session = null) => {
  const claimed = await Booking.findOneAndUpdate(
    { _id: bookingId, foodStock: "reserved" },
    { $set: { foodStock: "released" } },
    { session, new: false }
  ).lean();
  if (!claimed?.food?.length) return false;
  await giveBackStock(claimed.food, session);
  return true;
};

export const releaseFoodStockForBookings = async (bookingIds = []) => {
  let released = 0;
  for (const id of bookingIds) {
    try {
      if (await releaseFoodStockForBooking(id)) released += 1;
    } catch (error) {
      console.error("Releasing food stock failed:", id, error);
    }
  }
  return released;
};

/* ------------------------------------------------------------------ */
/* Order creation (after verified payment)                             */
/* ------------------------------------------------------------------ */

/** Seeds the sequence at startup so the first payments never race to create it. */
export const ensureFoodCounter = async () => {
  await Counter.updateOne({ _id: COUNTER_ID }, { $setOnInsert: { seq: ORDER_NO_START } }, { upsert: true });
};

const nextOrderNo = async (session) => {
  // One atomic step that also works when the counter does not exist yet. A seeded
  // counter created outside this transaction would be invisible to its snapshot.
  const counter = await Counter.findOneAndUpdate(
    { _id: COUNTER_ID },
    [{ $set: { seq: { $add: [{ $ifNull: ["$seq", ORDER_NO_START] }, 1] } } }],
    { new: true, upsert: true, updatePipeline: true, session }
  );
  return `FO${counter.seq}`;
};

/**
 * Creates the FoodOrder for a booking that has just been paid. Call inside the
 * same transaction that marks the booking paid. Safe to call twice: the unique
 * `bookingId` index and the lookup below mean there is only ever one order.
 *
 * Returns { order, created } or null when the booking has no food.
 */
export const createFoodOrderForBooking = async ({ booking, session }) => {
  if (!booking?.food?.length) return null;

  const existing = await FoodOrder.findOne({ bookingId: booking._id }).session(session);
  if (existing) return { order: existing, created: false };

  // Stock normally stays reserved from checkout. If it was released meanwhile,
  // take it again; failing here aborts the booking and refunds the customer.
  if (booking.foodStock !== "reserved") {
    await reserveFoodStock(booking.food, session);
  }

  const [cinema, movie, user] = await Promise.all([
    Seat.findOne({ cinemaId: booking.cinemaId }).select("name organizationId").session(session).lean(),
    Movie.findById(booking.itemId).select("name title").session(session).lean(),
    User.findById(booking.userId).select("name").session(session).lean(),
  ]);

  const items = booking.food.map((line) => ({
    foodItemId: line.foodItemId,
    name: line.name,
    price: line.price,
    qty: line.qty,
  }));

  const [order] = await FoodOrder.create(
    [
      {
        orderNo: await nextOrderNo(session),
        bookingId: booking._id,
        userId: booking.userId,
        theatreId: booking.cinemaId,
        organizationId: cinema?.organizationId || null,
        showId: booking.showId || "",
        showStartsAt: getShowStartTime(booking.date, booking.slot),
        screenName: cinema?.name || "",
        movieTitle: movie?.title || movie?.name || "",
        customerName: user?.name || "",
        items,
        totalAmount: items.reduce((sum, line) => sum + line.price * line.qty, 0),
        status: "pending",
        statusHistory: [{ status: "pending", at: new Date(), byName: "system", note: "Payment verified" }],
      },
    ],
    { session }
  );

  booking.foodOrderId = order._id;
  booking.foodStock = "consumed";
  await booking.save({ session });

  return { order, created: true };
};

/** After the transaction commits: tell the counter and the customer. Never throws. */
export const announceNewFoodOrder = async (result) => {
  if (!result?.created) return;
  try {
    const { order } = result;
    emitFoodNew(order);
    emitFoodStatus(order);
    await warnLowStock(order);
  } catch (error) {
    console.error("Food order announcement failed:", error);
  }
};

const warnLowStock = async (order) => {
  if (!order.organizationId) return;
  const { lowStockThreshold } = await getFoodSettings();
  const items = await FoodItem.find({
    _id: { $in: order.items.map((line) => line.foodItemId) },
    stock: { $type: "number", $lte: lowStockThreshold },
  })
    .select("name stock")
    .lean();

  for (const item of items) {
    await notifyOrganization(
      order.organizationId,
      {
        title: "Low stock",
        message: `${item.name} is down to ${item.stock}.`,
        key: `food-low:${item._id}:${item.stock}`,
      },
      ["owner", "manager"]
    );
  }
};

/* ------------------------------------------------------------------ */
/* Cancellation                                                        */
/* ------------------------------------------------------------------ */

/**
 * Called inside the booking-cancellation transaction, before the booking is marked
 * cancelled. Throws when food can no longer be refunded; otherwise cancels a
 * pending order and returns its stock. The food amount is part of the booking
 * payment, so it is refunded together with the tickets.
 */
export const cancelFoodOrderForBooking = async ({ booking, session, reason = "Booking cancelled" }) => {
  const order = await FoodOrder.findOne({ bookingId: booking._id }).session(session);
  if (!order || order.status === "cancelled") return null;

  const settings = await getFoodSettings();
  if (order.status !== "pending" && !settings.refundableAfterReady) {
    throw httpError(
      "The food for this booking has already been prepared, so the booking can no longer be cancelled.",
      400
    );
  }

  const wasPending = order.status === "pending";
  order.status = "cancelled";
  order.cancelledAt = new Date();
  order.cancelReason = reason;
  order.statusHistory.push({ status: "cancelled", at: new Date(), byName: "system", note: reason });
  await order.save({ session });

  // Prepared food cannot go back on the shelf.
  if (wasPending) await giveBackStock(order.items, session);
  return order;
};

/** After the cancellation transaction commits. Never throws. */
export const announceFoodCancelled = (order) => {
  if (!order) return;
  try {
    emitFoodStatus(order);
  } catch (error) {
    console.error("Food cancel announcement failed:", error);
  }
};

/* ------------------------------------------------------------------ */
/* Status changes                                                      */
/* ------------------------------------------------------------------ */

const STATUS_TEXT = {
  ready: { title: "Your food is ready", message: (o) => `Order ${o.orderNo} is ready. Show your booking QR at the counter.` },
};

/**
 * Staff move: pending -> ready -> completed, nothing else. `scope` pins the query
 * (for example the organization) so an order outside it is a 404, not a 403.
 */
export const advanceFoodOrder = async ({ orderId, to, actor, scope = {} }) => {
  if (!mongoose.isValidObjectId(orderId)) throw httpError("Order not found", 404);
  if (!["ready", "completed"].includes(to)) throw httpError("Status can only be set to ready or completed", 400);

  const current = await FoodOrder.findOne({ _id: orderId, ...scope }).select("status").lean();
  if (!current) throw httpError("Order not found", 404);
  if (NEXT_STATUS[current.status] !== to) {
    throw httpError(`An order that is ${current.status} cannot be marked ${to}`, 409);
  }

  const now = new Date();
  const set = { status: to };
  if (to === "ready") set.readyAt = now;
  if (to === "completed") {
    set.completedAt = now;
    set.handledBy = actor?.id || null;
  }

  // The status in the filter makes a double tap or a race lose cleanly.
  const order = await FoodOrder.findOneAndUpdate(
    { _id: orderId, ...scope, status: current.status },
    {
      $set: set,
      $push: { statusHistory: { status: to, at: now, by: actor?.id || null, byName: actor?.name || "" } },
    },
    { new: true }
  );
  if (!order) throw httpError("This order was just updated by someone else. Refresh and try again.", 409);

  await afterStatusChange(order);
  return order;
};

/** Admin override: forward moves (skipping allowed) or cancellation, always with a reason. */
export const adminOverrideFoodOrder = async ({ orderId, to, reason, actor }) => {
  if (!mongoose.isValidObjectId(orderId)) throw httpError("Order not found", 404);
  if (!["ready", "completed", "cancelled"].includes(to)) throw httpError("Invalid status", 400);
  if (!String(reason || "").trim()) throw httpError("A reason is required", 400);

  const order = await FoodOrder.findById(orderId);
  if (!order) throw httpError("Order not found", 404);

  const rank = { pending: 0, ready: 1, completed: 2 };
  if (to === "cancelled") {
    if (!["pending", "ready"].includes(order.status)) throw httpError(`A ${order.status} order cannot be cancelled`, 409);
  } else if (!(order.status in rank) || rank[to] <= rank[order.status]) {
    throw httpError(`An order that is ${order.status} cannot be marked ${to}`, 409);
  }

  const before = order.status;
  const now = new Date();
  const wasPending = before === "pending";
  order.status = to;
  if (to === "ready") order.readyAt = now;
  if (to === "completed") {
    order.completedAt = now;
    order.readyAt = order.readyAt || now;
    order.handledBy = actor?.id || null;
  }
  if (to === "cancelled") {
    order.cancelledAt = now;
    order.cancelReason = String(reason).trim();
  }
  order.statusHistory.push({
    status: to,
    at: now,
    by: actor?.id || null,
    byName: actor?.name || "admin",
    note: `Admin override: ${String(reason).trim()}`,
  });
  await order.save();

  if (to === "cancelled" && wasPending) await giveBackStock(order.items, null);
  await afterStatusChange(order);
  return { order, before };
};

const afterStatusChange = async (order) => {
  try {
    emitFoodStatus(order);
    const text = STATUS_TEXT[order.status];
    if (text) {
      await notifyUser({
        userId: order.userId,
        type: "marketplace",
        title: text.title,
        message: text.message(order),
        dedupeKey: `food:${order._id}:${order.status}`,
        path: "/profile/bookings",
      });
    }
  } catch (error) {
    console.error("Food status notification failed:", error);
  }
};

/* ------------------------------------------------------------------ */
/* Views                                                               */
/* ------------------------------------------------------------------ */

/** Shape staff and customers see. No contact details, ever. */
export const serializeFoodOrder = (order) => ({
  id: String(order._id),
  orderNo: order.orderNo,
  bookingId: String(order.bookingId),
  theatreId: order.theatreId,
  showId: order.showId,
  showStartsAt: order.showStartsAt,
  screenName: order.screenName,
  movieTitle: order.movieTitle,
  customerName: order.customerName,
  items: (order.items || []).map((line) => ({
    foodItemId: String(line.foodItemId),
    name: line.name,
    price: toRupees(line.price),
    qty: line.qty,
  })),
  totalAmount: toRupees(order.totalAmount),
  status: order.status,
  readyAt: order.readyAt || null,
  completedAt: order.completedAt || null,
  cancelledAt: order.cancelledAt || null,
  cancelReason: order.cancelReason || "",
  createdAt: order.createdAt,
});

export const serializeFoodItem = (item) => ({
  id: String(item._id),
  theatreId: item.theatreId,
  name: item.name,
  description: item.description || "",
  category: item.category,
  price: toRupees(item.price),
  pricePaise: item.price,
  image: item.image || "",
  stock: item.stock,
  isAvailable: item.isAvailable,
  soldOut: item.stock !== null && item.stock <= 0,
  disabledByAdmin: item.disabledByAdmin === true,
  disabledReason: item.disabledReason || "",
});
