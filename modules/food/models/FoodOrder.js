import mongoose, { Schema } from "mongoose";

export const FOOD_STATUSES = ["pending", "ready", "completed", "cancelled"];

/** Staff moves. Anything else is rejected; `cancelled` is system or admin only. */
export const NEXT_STATUS = { pending: "ready", ready: "completed" };

const lineSchema = new Schema(
  {
    foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", required: true },
    // Snapshots: later menu edits must not change an old order.
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    qty: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const foodOrderSchema = new Schema(
  {
    orderNo: { type: String, required: true },
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    theatreId: { type: String, required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", default: null },
    showId: { type: String, default: "" },
    showStartsAt: { type: Date, default: null },
    screenName: { type: String, default: "" },
    movieTitle: { type: String, default: "" },
    // Name only. Staff screens never get the customer's phone or email.
    customerName: { type: String, default: "" },
    items: { type: [lineSchema], default: [] },
    totalAmount: { type: Number, required: true, min: 0 },
    status: { type: String, enum: FOOD_STATUSES, default: "pending" },
    readyAt: Date,
    completedAt: Date,
    cancelledAt: Date,
    cancelReason: { type: String, default: "" },
    handledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    statusHistory: {
      type: [
        {
          _id: false,
          status: String,
          at: { type: Date, default: Date.now },
          by: { type: Schema.Types.ObjectId, ref: "User", default: null },
          byName: { type: String, default: "" },
          note: { type: String, default: "" },
        },
      ],
      default: [],
    },
  },
  { timestamps: true }
);

foodOrderSchema.index({ bookingId: 1 }, { unique: true });
foodOrderSchema.index({ orderNo: 1 }, { unique: true });
foodOrderSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
foodOrderSchema.index({ theatreId: 1, showId: 1, status: 1 });
foodOrderSchema.index({ userId: 1, createdAt: -1 });

export default mongoose.models.FoodOrder || mongoose.model("FoodOrder", foodOrderSchema, "food_orders");
