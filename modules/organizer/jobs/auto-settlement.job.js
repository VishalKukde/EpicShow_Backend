import { runAutoSettlement } from "../services/settlement.js";

const EVERY_MS = 60 * 60 * 1000;
let timer = null;
let running = false;

export function startAutoSettlementJob() {
  if (timer) return timer;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runAutoSettlement();
    } catch (error) {
      console.error("Auto settlement job failed:", error);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 30 * 1000);
  timer = setInterval(tick, EVERY_MS);
  return timer;
}
