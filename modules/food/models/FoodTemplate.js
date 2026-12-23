import mongoose, { Schema } from "mongoose";
import { FOOD_CATEGORIES } from "./FoodItem.js";

/**
 * A ready-made menu item that an organizer can copy onto a theatre's menu. Copies are
 * independent: editing or deleting the template never changes items already added.
 */
const foodTemplateSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: "", trim: true, maxlength: 500 },
    category: { type: String, enum: FOOD_CATEGORIES, default: "other" },
    /** Paise. The organizer sets the real price when adding. */
    suggestedPrice: { type: Number, required: true, min: 0, validate: { validator: Number.isInteger, message: "price must be an integer number of paise" } },
    image: { type: String, default: "", trim: true },
    isActive: { type: Boolean, default: true },
    /** Built-in defaults carry a key so re-seeding never duplicates them. */
    seedKey: { type: String, default: undefined },
  },
  { timestamps: true }
);

foodTemplateSchema.index({ seedKey: 1 }, { unique: true, sparse: true });
foodTemplateSchema.index({ category: 1, name: 1 });

export default mongoose.models.FoodTemplate || mongoose.model("FoodTemplate", foodTemplateSchema, "food_templates");
