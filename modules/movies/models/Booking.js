import mongoose from "mongoose";

const BookingSchema = new mongoose.Schema({
  userId:String,
  cinemaId: String,
  itemId: String,
  showId: {
    type: String,
    trim: true,
    index: true,
  },
  date: String,
  slot: String,
  seatIds: [String],
  // Events only: what was bought per ticket type. seatIds holds one code per ticket.
  tickets: {
    type: [{ _id: false, key: String, name: String, price: Number, quantity: Number }],
    default: undefined,
  },
  amount: Number,
  coupon: String,
  couponId: {
    type: String,
    default: null,
  },
  userCouponId: {
    type: String,
    default: null,
  },
  couponDiscount: {
    type: Number,
    default: 0,
    min: 0,
  },
  paymentId: {
    type: String,
    trim: true,
    default: null,
  },
  razorpayOrderId: {
    type: String,
    trim: true,
    default: null,
  },
  rewardPointsRedeemed: {
    type: Number,
    default: 0,
    min: 0,
  },
  rewardDiscount: {
    type: Number,
    default: 0,
    min: 0,
  },

  status: {
    type: String,
    enum: ["pending", "paid", "failed", "cancelled", "expired"],
    default: "pending"
  },

  showType: String,
  /** Set when an organizer or admin cancels a paid event booking and refunds it to the wallet. */
  cancelledAt: Date,
  cancelReason: String,
  refundedAmount: { type: Number, default: 0 },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

BookingSchema.index({ userId: 1, status: 1 });

export default mongoose.model("Booking", BookingSchema);
