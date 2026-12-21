import mongoose, { Schema } from "mongoose";

/**
 * Some seats of a booking, handed to a friend as their own entry code. The booking's own code stops admitting
 * those seats while the pass is active, so a seat can never get in twice.
 */
const ticketPassSchema = new Schema(
  {
    bookingId: { type: Schema.Types.ObjectId, required: true, index: true },
    /** "b" (movie, event, gaming) or "s" (sport), as in the ticket token. */
    kind: { type: String, enum: ["b", "s"], required: true },
    userId: { type: String, required: true },
    seats: { type: [String], required: true },
    name: { type: String, default: "", maxlength: 40 },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One active pass per seat, even when two requests arrive together.
ticketPassSchema.index({ bookingId: 1, seats: 1 }, { unique: true, partialFilterExpression: { revokedAt: null } });

export default mongoose.models.TicketPass || mongoose.model("TicketPass", ticketPassSchema);
