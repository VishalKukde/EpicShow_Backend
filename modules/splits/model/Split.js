import mongoose from "mongoose";

// "Book with friends": the organiser has already paid for the booking in full.
// Each share is a request for one friend to pay part of it back to the organiser.

const shareSchema = new mongoose.Schema({
  // Secret part of the friend's private link.
  token: { type: String, required: true },
  email: { type: String, required: true },
  amountPaise: { type: Number, required: true, min: 100 },
  status: { type: String, enum: ["pending", "paid", "revoked"], default: "pending" },
  payerId: { type: String, default: null },
  paidAt: { type: Date, default: null },
  method: { type: String, default: null },
  paymentId: { type: String, default: null },
});

const splitSchema = new mongoose.Schema(
  {
    // One split per booking. The unique index settles simultaneous requests.
    bookingId: { type: String, required: true, unique: true },
    organiserId: { type: String, required: true, index: true },
    title: { type: String, required: true },
    when: { type: String, default: "" },
    // Lifetime count, so replacing a split cannot be used to send endless mail.
    invitesSent: { type: Number, default: 0 },
    shares: [shareSchema],
  },
  { timestamps: true }
);

splitSchema.index({ "shares.token": 1 });

export default mongoose.models.Split || mongoose.model("Split", splitSchema);
