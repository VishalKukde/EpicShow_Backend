import Event from "../../event/models/Event.js";
import { moveListing } from "../services/lifecycle.js";

const EVERY_MS = 60 * 1000;
const SYSTEM = { id: null, name: "System", role: "system" };

let timer = null;
let running = false;

/** Publishes scheduled listings whose time has come and completes finished ones. */
export async function runListingLifecycle() {
  const now = new Date();
  const due = await Event.find({ lifecycle: "scheduled", publishAt: { $lte: now } }).limit(200);
  for (const event of due) {
    await moveListing(event, "publish", SYSTEM).catch((e) => console.error("Publish failed:", event._id, e.message));
  }
  const over = await Event.find({ lifecycle: "published", endDateTime: { $lt: now } }).limit(200);
  for (const event of over) {
    await moveListing(event, "complete", SYSTEM).catch((e) => console.error("Complete failed:", event._id, e.message));
  }
}

export function startListingLifecycleJob() {
  if (timer) return timer;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runListingLifecycle();
    } catch (error) {
      console.error("Listing lifecycle job failed:", error);
    } finally {
      running = false;
    }
  };
  tick();
  timer = setInterval(tick, EVERY_MS);
  return timer;
}
