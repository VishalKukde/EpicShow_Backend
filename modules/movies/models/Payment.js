import mongoose from "mongoose";

const PaymentSchema = new mongoose.Schema({
  paymentFor: {
    type: String,
    enum: ["booking", "subscription"],
    default: "booking",
    index: true,
  },

  bookingType: {
    type: String,
    trim: true,
    default: null,
    index: true,
  },

  showType: {
    type: String,
    trim: true,
    default: null,
  },

  title: {
    type: String,
    trim: true,
    default: null,
  },

  details: {
    type: String,
    trim: true,
    default: null,
  },

  bookingId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Booking",
    required: function () {
      return this.paymentFor !== "subscription";
    },
    default: null,
  },

  subscriptionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Subscription",
    default: null,
  },

  orderId: {
    type: String,
    required: true
  },

  paymentId: {
    type: String,
    required: true,
    unique: true // prevent duplicate payment insert
  },

  signature: {
    type: String,
    required: true
  },

  method: {
    type: String // upi, card, netbanking, wallet
  },

  amount: {
    type: Number,
    required: true
  },

  currency: {
    type: String,
    default: "INR"
  },

  status: {
    type: String,
    enum: ["success", "failed", "refunded","refund_initiated"],
    required: true
  },
    refundId: { type: String},

}, { timestamps: true });

PaymentSchema.index({ bookingId: 1 });
PaymentSchema.index({ subscriptionId: 1 });

export default mongoose.model("Payment", PaymentSchema);
