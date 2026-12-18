import mongoose, { Schema } from "mongoose";

export const PAYOUT_STATUSES = ["pending", "processing", "paid", "failed", "cancelled"];

/** One settlement of an organization's sales for a period. Only admins write these. */
const payoutSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    bookingCount: { type: Number, default: 0 },
    ticketCount: { type: Number, default: 0 },
    grossSales: { type: Number, default: 0 },
    /** Refunds issued in this period for sales settled in an earlier one. */
    refundAdjustments: { type: Number, default: 0 },
    commissionRate: { type: Number, required: true },
    commission: { type: Number, default: 0 },
    deductions: { type: Number, default: 0 },
    deductionNote: { type: String, default: "" },
    netPayable: { type: Number, default: 0 },
    /** Commission invoice number, assigned when the settlement is created. */
    invoiceNumber: { type: String, default: undefined, unique: true, sparse: true },
    /** True when the settlement was created by the scheduled job, not by an admin. */
    auto: { type: Boolean, default: false },
    status: { type: String, enum: PAYOUT_STATUSES, default: "pending", index: true },
    reference: { type: String, default: "", trim: true },
    note: { type: String, default: "" },
    history: {
      type: [
        {
          _id: false,
          status: String,
          at: Date,
          by: { type: Schema.Types.ObjectId, ref: "User" },
          note: String,
          reference: String,
        },
      ],
      default: [],
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

payoutSchema.index({ organizationId: 1, periodEnd: -1 });

export default mongoose.models.OrganizerPayout || mongoose.model("OrganizerPayout", payoutSchema);
