import mongoose from "mongoose";

// One row per Expo push token (a phone). A token belongs to one user at a time.
const pushDeviceSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, enum: ["android", "ios"], required: true },
    lastSuccessAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.models.PushDevice || mongoose.model("PushDevice", pushDeviceSchema);
