import mongoose, { Schema } from "mongoose";

export const ORG_STATUSES = ["pending", "active", "suspended", "deactivated"];
export const KYC_STATUSES = ["unsubmitted", "pending", "verified", "rejected"];

/** An organizer business. Verification and activation are decided by an admin only. */
const organizationSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    logo: { type: String, default: "" },
    description: { type: String, default: "", maxlength: 2000 },
    contactEmail: { type: String, default: "", trim: true, lowercase: true },
    contactPhone: { type: String, default: "", trim: true },
    website: { type: String, default: "", trim: true },
    address: {
      line: { type: String, default: "", trim: true },
      city: { type: String, default: "", trim: true },
      state: { type: String, default: "", trim: true },
      pincode: { type: String, default: "", trim: true },
    },

    kyc: {
      status: { type: String, enum: KYC_STATUSES, default: "unsubmitted" },
      legalName: { type: String, default: "", trim: true },
      businessType: { type: String, default: "", trim: true },
      taxId: { type: String, default: "", trim: true },
      documents: {
        type: [{ _id: false, label: String, url: String }],
        default: [],
      },
      note: { type: String, default: "" },
      submittedAt: { type: Date, default: null },
      reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      reviewedAt: { type: Date, default: null },
    },

    status: { type: String, enum: ORG_STATUSES, default: "pending", index: true },
    statusReason: { type: String, default: "" },
    ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },

    /** Random code in the public scanner link (/scan/<code>). Resetting it retires the old link. */
    scanCode: { type: String, default: undefined, unique: true, sparse: true },

    /** Percent of net sales kept by the platform. null = use the platform default. */
    commissionRate: { type: Number, default: null, min: 0, max: 100 },
    commissionHistory: {
      type: [{ _id: false, rate: Number, effectiveFrom: Date, setBy: { type: Schema.Types.ObjectId, ref: "User" } }],
      default: [],
    },

    limits: {
      /** 0 = no limit. */
      maxActiveListings: { type: Number, default: 0, min: 0 },
      canCreateListings: { type: Boolean, default: true },
    },
  },
  { timestamps: true }
);

organizationSchema.index({ name: "text" });

export default mongoose.models.Organization || mongoose.model("Organization", organizationSchema);
