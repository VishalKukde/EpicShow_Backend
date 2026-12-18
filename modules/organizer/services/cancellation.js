// Refunds for cancelled events and single bookings. Every refund goes to the
// buyer's wallet, like the rest of the platform. Each booking is claimed with a
// compare-and-set on its status, so running this twice never pays anyone twice.
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import CheckIn from "../models/CheckIn.js";
import { creditRefundToWallet } from "../../wallet/service/wallet-refund.service.js";
import { notifyOne } from "./notify.js";

const money = (v) => Math.round(Number(v || 0) * 100) / 100;

/** Refunds one paid event booking. Returns { refunded, amount } or { refunded:false, reason }. */
export async function refundBooking(bookingId, { reason, title = "your event" }) {
  const claimed = await Booking.findOneAndUpdate(
    { _id: bookingId, showType: "event", status: "paid" },
    { $set: { status: "cancelled", cancelledAt: new Date(), cancelReason: reason } },
    { new: true }
  );
  if (!claimed) return { refunded: false, reason: "not_paid" };

  const amount = money(claimed.amount);
  try {
    const payment = await Payment.findOne({ bookingId: claimed._id, status: "success" }).select("_id").lean();
    if (amount > 0) {
      await creditRefundToWallet({
        userId: claimed.userId,
        amount,
        note: `Refund for ${title}`,
        bookingId: claimed._id,
        paymentRecordId: payment?._id || null,
        source: "refund",
      });
    }
    await Booking.updateOne({ _id: claimed._id }, { $set: { refundedAmount: amount } });
    if (payment) await Payment.updateOne({ _id: payment._id }, { $set: { status: "refunded" } });
  } catch (error) {
    // Put the booking back so the refund can be retried instead of being lost.
    await Booking.updateOne({ _id: claimed._id, status: "cancelled" }, { $set: { status: "paid" }, $unset: { cancelledAt: "", cancelReason: "" } });
    console.error("Booking refund failed:", claimed._id, error.message);
    return { refunded: false, reason: "failed" };
  }

  notifyOne(claimed.userId, {
    title: "Booking cancelled and refunded",
    message: `₹${amount} for ${title} was refunded to your EpicShow wallet. ${reason ? `Reason: ${reason}` : ""}`.trim(),
    key: `refund:${claimed._id}`,
    path: "/profile",
  }).catch(() => {});
  return { refunded: true, amount };
}

/** Refunds every paid booking of a cancelled listing. Safe to run again to pick up failures. */
export async function refundListingBookings(event, { reason }) {
  const ids = await Booking.find({ showType: "event", itemId: String(event._id), status: "paid" }).select("_id").lean();
  const result = { total: ids.length, refunded: 0, failed: 0, amount: 0 };
  for (const { _id } of ids) {
    const outcome = await refundBooking(_id, { reason: reason || "The event was cancelled", title: event.title });
    if (outcome.refunded) {
      result.refunded += 1;
      result.amount = money(result.amount + outcome.amount);
    } else if (outcome.reason === "failed") {
      result.failed += 1;
    }
  }
  return result;
}

/** A booking whose guests already walked in is not refunded one by one. */
export const wasCheckedIn = (bookingId) => CheckIn.exists({ bookingId });
