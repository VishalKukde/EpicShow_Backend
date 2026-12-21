import mongoose, { Schema } from "mongoose";

/** One booking's admissions. The unique booking index plus the seat list is what stops a seat being used twice. */
const checkInSchema = new Schema(
  {
    bookingId: { type: Schema.Types.ObjectId, ref: "Booking", required: true, unique: true },
    listingId: { type: Schema.Types.ObjectId, ref: "Event", required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    ticketCount: { type: Number, default: 1 },
    /** Which seats have entered: a booking split into seat passes can arrive in parts. */
    seatsIn: { type: [String], default: [] },
    /** Ticket category of each of those seats. */
    seatKeys: { type: [String], default: [] },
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
