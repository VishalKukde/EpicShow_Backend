import mongoose, { Schema } from "mongoose";

/** One admission. The unique booking index is what stops a ticket being used twice. */
const checkInSchema = new Schema(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking", required: true, unique: true },
    listingId: { type: Schema.Types.ObjectId, ref: "Event", required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    ticketCount: { type: Number, default: 1 },
    /** Set when an account holder scanned; door staff without an account use scannerStaffId. */
    scannedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    scannerStaffId: { type: Schema.Types.ObjectId, ref: "ScannerStaff", default: null },
    scannedByName: { type: String, default: "" },
    /** True when the scan was taken without a signal and synced later. */
    offline: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: "scannedAt", updatedAt: false } }
);

export default mongoose.models.CheckIn || mongoose.model("CheckIn", checkInSchema);
