// Email layout and in-app notification shared by every alert.
import Notification from "../../notifications/model/Notification.js";
import { emitUserNotification } from "../../chat/socket/chat.socket.js";
import { sendPushToUsers } from "../../push/service/push.service.js";
import { escapeHtml, sendEmail } from "../../../utils/email.js";
import { formatShowDate } from "./booking-view.service.js";

export const frontendUrl = (path) =>
  `${(process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "")}${path}`;

export const formatAmount = (amount) => `₹${Number(amount || 0).toFixed(2)}`;

export const bookingRows = (view, amountLabel = "Amount paid") => [
  ["Title", view.title],
  ["Venue", view.venue],
  ["Date", formatShowDate(view.date)],
  ["Time", view.time],
  ["Seats", view.seats],
  [amountLabel, formatAmount(view.amount)],
];

// Every value is escaped here, so callers pass plain text.
const renderEmail = ({ heading, intro, rows = [], linkLabel, link }) => `
<div style="background:#f4f6f9;padding:32px 16px;font-family:Segoe UI,Roboto,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;">
    <div style="background:#4f46e5;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:600;">Epic Show</div>
    <div style="padding:28px;">
      <h2 style="margin:0 0 12px;color:#111827;font-size:19px;">${escapeHtml(heading)}</h2>
      <p style="margin:0 0 18px;color:#374151;font-size:15px;line-height:1.6;">${escapeHtml(intro)}</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        ${rows
          .filter(([, value]) => value)
          .map(
            ([label, value]) => `<tr>
          <td style="padding:8px 0;color:#6b7280;border-bottom:1px solid #e5e7eb;">${escapeHtml(label)}</td>
          <td style="padding:8px 0;color:#111827;font-weight:600;text-align:right;border-bottom:1px solid #e5e7eb;">${escapeHtml(value)}</td>
        </tr>`
          )
          .join("")}
      </table>
      <a href="${escapeHtml(link)}" style="display:inline-block;margin-top:22px;background:#4f46e5;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:10px;font-size:14px;font-weight:600;">${escapeHtml(linkLabel)}</a>
    </div>
  </div>
</div>`;

export const sendAlertEmail = ({ to, subject, heading, intro, rows, linkLabel, path }) =>
  sendEmail({
    to,
    subject,
    html: renderEmail({ heading, intro, rows, linkLabel, link: frontendUrl(path) }),
  });

/** Stores and pushes a notification. A repeated dedupeKey does nothing. */
export const notifyUser = async ({ userId, type, title, message, dedupeKey, path }) => {
  let notification;
  try {
    notification = await Notification.create({
      user: userId,
      type,
      title,
      message,
      dedupeKey,
      metadata: { deepLink: path },
    });
  } catch (error) {
    if (error?.code === 11000) return;
    throw error;
  }

  emitUserNotification(userId, {
    id: String(notification._id),
    type,
    title,
    message,
    amount: null,
    metadata: notification.metadata,
    readAt: null,
    createdAt: notification.createdAt,
  });

  sendPushToUsers(userId, { title, message, url: path || "/profile/notifications", tag: dedupeKey, type });
};
