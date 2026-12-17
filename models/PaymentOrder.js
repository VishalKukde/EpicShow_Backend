import mongoose from "mongoose";

const PaymentOrderSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, unique: true },
    paymentId: { type: String },
    userId: { type: String, required: true, index: true },
    purpose: {
      type: String,
      required: true,
      enum: ["movie", "event", "sport", "gaming", "train", "wallet", "subscription", "split"],
    },
    refId: { type: String, default: null },
    amountPaise: { type: Number, required: true },
    consumedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.model("PaymentOrder", PaymentOrderSchema);
