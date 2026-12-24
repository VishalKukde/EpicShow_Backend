import PushDevice from "../model/PushDevice.js";
import { isExpoToken } from "../service/expo-push.service.js";

export const registerDevice = async (req, res) => {
  try {
    const { token, platform } = req.body || {};
    if (!isExpoToken(token) || !["android", "ios"].includes(platform)) {
      return res.status(400).json({ success: false, message: "Invalid device token or platform" });
    }
    // Unique on token: a phone that signs in as someone else moves to the new user.
    await PushDevice.findOneAndUpdate(
      { token },
      { $set: { user: req.user.id, platform } },
      { upsert: true, new: true }
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: "Could not save the device" });
  }
};

export const unregisterDevice = async (req, res) => {
  try {
    const { token } = req.body || {};
    if (typeof token !== "string" || !token) {
      return res.status(400).json({ success: false, message: "Token is required" });
    }
    await PushDevice.deleteOne({ token, user: req.user.id });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: "Could not remove the device" });
  }
};
