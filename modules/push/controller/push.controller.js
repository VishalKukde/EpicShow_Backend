import PushSubscription from "../model/PushSubscription.js";
import { getPublicKey, sendPushToUsers } from "../service/push.service.js";

export const publicKey = (_req, res) => {
  const key = getPublicKey();
  if (!key) return res.status(503).json({ success: false, message: "Push notifications are not configured" });
  res.json({ success: true, publicKey: key });
};

export const subscribe = async (req, res) => {
  try {
    const sub = req.body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      return res.status(400).json({ success: false, message: "Invalid subscription" });
    }
    if (typeof sub.endpoint !== "string" || sub.endpoint.length > 1000) {
      return res.status(400).json({ success: false, message: "Invalid subscription" });
    }
    await PushSubscription.findOneAndUpdate(
      { endpoint: sub.endpoint },
      { $set: { user: req.user.id, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) }, userAgent: String(req.headers["user-agent"] || "").slice(0, 200) } },
      { upsert: true, new: true }
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: "Could not save the subscription" });
  }
};

export const unsubscribe = async (req, res) => {
  try {
    const endpoint = req.body?.endpoint;
    if (endpoint) await PushSubscription.deleteOne({ endpoint, user: req.user.id });
    else await PushSubscription.deleteMany({ user: req.user.id });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: "Could not remove the subscription" });
  }
};

export const status = async (req, res) => {
  try {
    const endpoint = req.query?.endpoint;
    const count = await PushSubscription.countDocuments({ user: req.user.id, ...(endpoint ? { endpoint: String(endpoint) } : {}) });
    res.json({ success: true, enabled: count > 0, devices: count });
  } catch {
    res.status(500).json({ success: false, message: "Could not read the status" });
  }
};

export const sendTest = async (req, res) => {
  const result = await sendPushToUsers(req.user.id, { title: "Notifications are on", message: "You will get booking, refund and show alerts here.", url: "/profile/notifications", tag: "test" });
  res.json({ success: true, ...result });
};
