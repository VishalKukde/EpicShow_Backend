import mongoose, { Schema } from "mongoose";

/**
 * Door staff who only scan tickets. They do not need an EpicShow account: the owner
 * adds them by name and gives them a staff ID. They can reach nothing but check-in,
 * and only for the listings assigned to them.
 */
const scannerStaffSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    /** Keyed hash of the staff ID. The ID itself is shown once, to the owner, when created. */
    idHash: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    listingIds: { type: [{ type: Schema.Types.ObjectId, ref: "Event" }], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

scannerStaffSchema.index({ organizationId: 1, idHash: 1 }, { unique: true });

export default mongoose.models.ScannerStaff || mongoose.model("ScannerStaff", scannerStaffSchema);
