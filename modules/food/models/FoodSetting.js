import mongoose, { Schema } from "mongoose";

/** Single document of admin-controlled food rules. Kept apart from the public platform settings. */
const foodSettingSchema = new Schema(
  {
    key: { type: String, default: "food", unique: true },
    enabled: { type: Boolean, default: true },
    maxQtyPerItem: { type: Number, default: 10, min: 1, max: 50 },
    maxItemsPerOrder: { type: Number, default: 20, min: 1, max: 100 },
    /** Whether the food amount is refunded when the booking is cancelled after the order is ready. */
    refundableAfterReady: { type: Boolean, default: false },
    lowStockThreshold: { type: Number, default: 5, min: 0, max: 1000 },
    /** Pending orders older than this are flagged as late to the admin. */
    lateAfterMinutes: { type: Number, default: 15, min: 1, max: 240 },
    /** Complete uncollected `ready` orders some hours after the show starts. */
    autoComplete: {
      enabled: { type: Boolean, default: false },
      afterShowStartHours: { type: Number, default: 4, min: 1, max: 24 },
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

export default mongoose.models.FoodSetting || mongoose.model("FoodSetting", foodSettingSchema, "food_settings");
