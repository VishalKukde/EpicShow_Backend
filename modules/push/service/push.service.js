import * as webpush from "web-push";
import PushSubscription from "../model/PushSubscription.js";

let configured = false;
const configure = () => {
  if (configured) return true;
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return false;
  webpush.setVapidDetails(VAPID_SUBJECT || "https://epicshow.app", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  configured = true;
  return true;
};

export const getPublicKey = () => process.env.VAPID_PUBLIC_KEY || "";

const shorten = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text || "");

/**
 * Sends a push to every device the given users enabled. It never throws: a failed push must not break
 * the booking, refund or notification that triggered it. Dead subscriptions (404/410) are removed.
 */
export const sendPushToUsers = async (userIds, { title, message, url = "/profile/notifications", tag, type } = {}) => {
  try {
    if (!configure() || !title) return { sent: 0, removed: 0 };
    const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String))];
    if (!ids.length) return { sent: 0, removed: 0 };

    const subs = await PushSubscription.find({ user: { $in: ids } }).lean();
    if (!subs.length) return { sent: 0, removed: 0 };

    const body = JSON.stringify({ title: shorten(title, 80), body: shorten(message, 180), url, tag: tag || type || "epicshow", type });
    let sent = 0;
    const dead = [];
    const ok = [];

    await Promise.all(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, body, { TTL: 60 * 60 * 24 });
          sent += 1;
          ok.push(sub._id);
        } catch (error) {
          if (error?.statusCode === 404 || error?.statusCode === 410) dead.push(sub._id);
        }
      })
    );

    if (dead.length) await PushSubscription.deleteMany({ _id: { $in: dead } });
    if (ok.length) await PushSubscription.updateMany({ _id: { $in: ok } }, { $set: { lastSuccessAt: new Date() } });
    return { sent, removed: dead.length };
  } catch (error) {
    console.error("Push send failed:", error?.message);
    return { sent: 0, removed: 0 };
  }
};
