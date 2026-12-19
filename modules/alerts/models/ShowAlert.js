import mongoose from "mongoose";

/**
 * "Notify me" subscriptions. The _id is built from user, type and show, so one
 * user can only hold one subscription per show. notifiedAt is claimed atomically
 * before sending; subscribing again resets it.
 */
const showAlertSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: ["soldout", "release", "launch"], required: true },
    category: { type: String, enum: ["movie", "sport", "gaming", "event"], required: true },
    itemId: { type: String, required: true },
    // Movies only: one film has many shows.
    showId: { type: String, default: null },
    notifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

showAlertSchema.index({ type: 1, notifiedAt: 1, category: 1, itemId: 1 });

export default mongoose.models.ShowAlert || mongoose.model("ShowAlert", showAlertSchema);
