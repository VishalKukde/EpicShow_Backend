// Booking, cancellation and refund emails, plus "seat freed" alerts.
import User from "../user/model/User.js";
import { onAppEvent } from "../../utils/appEvents.js";
import { loadBookingView } from "./services/booking-view.service.js";
import {
  bookingRows,
  formatAmount,
  sendAlertEmail,
} from "./services/message.service.js";
import { notifySeatFreed } from "./services/show-alert.service.js";
import { sendPushToUsers } from "../push/service/push.service.js";
import { pushToApp } from "../push/service/expo-push.service.js";

const findRecipient = (userId) => User.findById(userId).select("name email").lean();

const sendConfirmationEmail = async ({ userId, bookingId, category }) => {
  const [user, view] = await Promise.all([
    findRecipient(userId),
    loadBookingView(bookingId, category),
  ]);
  if (!user || !view) return;

  pushToApp(userId, { title: "Booking confirmed", body: view.title, data: { type: "booking_confirmed", bookingId: String(bookingId), category: view.category || category } });
  await sendAlertEmail({
    to: user.email,
    subject: `Booking confirmed: ${view.title}`,
    heading: "Your booking is confirmed",
    intro: `Hello ${user.name}, here are your ticket details.`,
    rows: bookingRows(view),
    linkLabel: "View ticket",
    path: view.ticketPath,
  });

  sendPushToUsers(userId, { title: "Booking confirmed", message: view.title, url: view.ticketPath, tag: `booking-${bookingId}`, type: "booking" });
};

const sendCancellationEmail = async ({ userId, bookingId, category }) => {
  const [user, view] = await Promise.all([
    findRecipient(userId),
    loadBookingView(bookingId, category),
  ]);
  if (!user || !view) return;

  // Every cancellation refund waits for an admin before it reaches the wallet.
  const refundNote = " Your refund will be added to your wallet once it is approved.";

  await sendAlertEmail({
    to: user.email,
    subject: `Booking cancelled: ${view.title}`,
    heading: "Your booking was cancelled",
    intro: `Hello ${user.name}, this booking has been cancelled.${refundNote}`,
    rows: bookingRows(view, "Booking amount"),
    linkLabel: "View booking",
    path: view.ticketPath,
  });

  sendPushToUsers(userId, { title: "Booking cancelled", message: view.title, url: view.ticketPath, tag: `cancel-${bookingId}`, type: "booking" });
};

// bookingId is null for refunds that are not tied to a booking (Pro subscription).
const sendRefundEmail = async ({ userId, amount, bookingId }) => {
  const [user, view] = await Promise.all([
    findRecipient(userId),
    bookingId ? loadBookingView(bookingId) : null,
  ]);
  if (!user) return;

  // A booking that never completed has no ticket to show.
  const hasTicket = view && !["pending", "failed"].includes(view.status);

  pushToApp(userId, { title: "Refund credited", body: `${formatAmount(amount)} was added to your wallet.`, data: { type: "refund_credited", ...(bookingId ? { bookingId: String(bookingId) } : {}) } });
  await sendAlertEmail({
    to: user.email,
    subject: `Refund of ${formatAmount(amount)} added to your wallet`,
    heading: "Refund credited to your wallet",
    intro: `Hello ${user.name}, ${formatAmount(amount)} has been added to your Epic Show wallet.`,
    rows: view
      ? [...bookingRows(view, "Booking amount"), ["Amount refunded", formatAmount(amount)]]
      : [["Amount refunded", formatAmount(amount)]],
    linkLabel: hasTicket ? "View ticket" : "Open wallet",
    path: hasTicket ? view.ticketPath : "/profile/wallet",
  });

  sendPushToUsers(userId, { title: "Refund credited", message: `${formatAmount(amount)} was added to your wallet.`, url: "/profile/wallet", tag: `refund-${bookingId || Date.now()}`, type: "wallet_refund" });
};

let registered = false;

export const registerAlertListeners = () => {
  if (registered) return;
  registered = true;

  onAppEvent("booking:confirmed", sendConfirmationEmail);
  onAppEvent("booking:cancelled", sendCancellationEmail);
  onAppEvent("booking:cancelled", notifySeatFreed);
  onAppEvent("wallet:refunded", sendRefundEmail);
};
