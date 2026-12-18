import mongoose, { Schema } from "mongoose";

/** Gap-free sequences, e.g. invoice numbers. */
const counterSchema = new Schema({ _id: { type: String }, seq: { type: Number, default: 0 } }, { versionKey: false });

export default mongoose.models.OrganizerCounter || mongoose.model("OrganizerCounter", counterSchema, "organizer_counters");
