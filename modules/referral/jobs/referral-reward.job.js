import { settleReferrals } from "../service/referral.service.js";

const RUN_EVERY_MS = 5 * 60 * 1000;

let intervalId = null;
let isRunning = false;

/** Pays referrals whose booked show or journey has started. */
const run = async () => {
  if (isRunning) return;
  isRunning = true;
  try {
    await settleReferrals({ referralDueAt: { $lte: new Date() } });
  } catch (error) {
    console.error("Referral reward job failed:", error);
  } finally {
    isRunning = false;
  }
};

export function startReferralRewardJob() {
  if (intervalId) return intervalId;

  run();
  intervalId = setInterval(run, RUN_EVERY_MS);

  return intervalId;
}
