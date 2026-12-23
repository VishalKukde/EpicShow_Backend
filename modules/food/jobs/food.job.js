import FoodOrder from "../models/FoodOrder.js";
import { getFoodSettings } from "../services/food-settings.service.js";
import { ensureFoodCounter } from "../services/food-order.service.js";
import { emitFoodLate, emitFoodStatus } from "../socket/food.socket.js";

const RUN_EVERY_MS = 5 * 60 * 1000;

let intervalId = null;
let running = false;
const alertedLate = new Set();

/** Optional: close `ready` orders nobody collected, some hours after the show started. */
export const autoCompleteUncollected = async (settings) => {
  if (!settings.autoComplete.enabled) return 0;
  const cutoff = new Date(Date.now() - settings.autoComplete.afterShowStartHours * 3600 * 1000);
  const now = new Date();

  const stale = await FoodOrder.find({ status: "ready", showStartsAt: { $ne: null, $lte: cutoff } }).select("_id").lean();
  let done = 0;
  for (const { _id } of stale) {
    const order = await FoodOrder.findOneAndUpdate(
      { _id, status: "ready" },
      {
        $set: { status: "completed", completedAt: now },
        $push: { statusHistory: { status: "completed", at: now, byName: "system", note: "Auto-completed after the show" } },
      },
      { new: true }
    );
    if (order) {
      emitFoodStatus(order);
      done += 1;
    }
  }
  return done;
};

/** Tells admins about pending orders that have waited too long (once per order per process). */
export const flagLateOrders = async (settings) => {
  const cutoff = new Date(Date.now() - settings.lateAfterMinutes * 60 * 1000);
  const late = await FoodOrder.find({ status: "pending", createdAt: { $lte: cutoff } })
    .select("orderNo theatreId createdAt")
    .limit(100)
    .lean();
  for (const order of late) {
    const key = String(order._id);
    if (alertedLate.has(key)) continue;
    alertedLate.add(key);
    emitFoodLate({ id: key, orderNo: order.orderNo, theatreId: order.theatreId, createdAt: order.createdAt });
  }
  // Keep the memory bounded.
  if (alertedLate.size > 5000) alertedLate.clear();
  return late.length;
};

const run = async () => {
  if (running) return;
  running = true;
  try {
    const settings = await getFoodSettings({ fresh: true });
    await autoCompleteUncollected(settings);
    await flagLateOrders(settings);
  } catch (error) {
    console.error("Food job failed:", error);
  } finally {
    running = false;
  }
};

export const startFoodJob = () => {
  if (intervalId) return intervalId;
  ensureFoodCounter().catch((error) => console.error("Food counter setup failed:", error));
  intervalId = setInterval(run, RUN_EVERY_MS);
  return intervalId;
};
