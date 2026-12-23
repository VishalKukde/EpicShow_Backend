import mongoose, { Schema } from "mongoose";

export const FOOD_CATEGORIES = ["popcorn", "snacks", "meals", "desserts", "combo", "drinks", "other"];

/** Menus are shown as two groups. Everything that is not a drink is food. */
export const BEVERAGE_CATEGORIES = ["drinks"];

/**
 * One item on a theatre's menu. A theatre is a cinema layout, identified by its
 * `cinemaId` string (there is no separate theatre collection in this codebase).
 * Prices are integer paise.
 */
const foodItemSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    theatreId: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: "", trim: true, maxlength: 500 },
    category: { type: String, enum: FOOD_CATEGORIES, default: "other" },
    price: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: "price must be an integer number of paise" },
    },
    image: { type: String, default: "", trim: true },
    /** null = unlimited. */
    stock: { type: Number, default: null, min: 0 },
    isAvailable: { type: Boolean, default: true },
    /** Set by an admin in an emergency; an organizer cannot turn it back on. */
    disabledByAdmin: { type: Boolean, default: false },
    disabledReason: { type: String, default: "" },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true }
);

foodItemSchema.index({ theatreId: 1, isAvailable: 1, isDeleted: 1 });
foodItemSchema.index({ organizationId: 1 });

export default mongoose.models.FoodItem || mongoose.model("FoodItem", foodItemSchema, "food_items");
