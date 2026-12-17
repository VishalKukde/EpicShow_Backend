import mongoose from "mongoose";

// One row per booking that has been reminded. The booking id is the _id, so
// inserting it is an atomic claim: a second insert fails with E11000.
const reminderLogSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    category: { type: String, required: true },
  },
  { timestamps: true }
);

export default mongoose.models.ReminderLog || mongoose.model("ReminderLog", reminderLogSchema);
