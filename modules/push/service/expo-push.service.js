import PushDevice from "../model/PushDevice.js";

const EXPO_URL = "https://exp.host/--/api/v2/push/send";
const BATCH = 100;

export const isExpoToken = (token) =>
  typeof token === "string" && token.length <= 200 && /^(Expo|Exponent)PushToken\[[^\]\s]+\]$/.test(token);

const shorten = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text || "");

/**
 * Sends a push to every phone the user registered. It never throws: a failed push must not break the
 * booking, refund or wallet credit that triggered it. Tokens Expo reports as DeviceNotRegistered are deleted.
 * data: { type, bookingId?, category? } is delivered to the app for deep linking.
 */
export const sendExpoPush = async (userId, { title, body, data = {} } = {}) => {
  try {
    if (!userId || !title) return { sent: 0, removed: 0 };
    const devices = await PushDevice.find({ user: userId }).lean();
    if (!devices.length) return { sent: 0, removed: 0 };

    let sent = 0;
    const dead = [];
    const ok = [];

    for (let i = 0; i < devices.length; i += BATCH) {
      const chunk = devices.slice(i, i + BATCH);
      const messages = chunk.map((d) => ({
        to: d.token,
        title: shorten(title, 80),
        body: shorten(body, 180),
        data,
        sound: "default",
        channelId: "default",
      }));
      try {
        const res = await fetch(EXPO_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", "Accept-Encoding": "gzip, deflate" },
          body: JSON.stringify(messages),
        });
        const json = await res.json().catch(() => null);
        const tickets = Array.isArray(json?.data) ? json.data : [];
        tickets.forEach((ticket, idx) => {
          const device = chunk[idx];
          if (!device) return;
          if (ticket?.status === "ok") {
            sent += 1;
            ok.push(device._id);
          } else if (ticket?.details?.error === "DeviceNotRegistered") {
            dead.push(device._id);
          }
        });
      } catch (error) {
        console.error("Expo push batch failed:", error?.message);
      }
    }

    if (dead.length) await PushDevice.deleteMany({ _id: { $in: dead } });
    if (ok.length) await PushDevice.updateMany({ _id: { $in: ok } }, { $set: { lastSuccessAt: new Date() } });
    return { sent, removed: dead.length };
  } catch (error) {
    console.error("Expo push failed:", error?.message);
    return { sent: 0, removed: 0 };
  }
};

/** Fire-and-forget wrapper for call sites: never rejects, never blocks. */
export const pushToApp = (userId, payload) => {
  try {
    sendExpoPush(userId, payload).catch(() => {});
  } catch {
    /* ignore */
  }
};
