import mongoose, { Schema } from "mongoose";

/** A one-time challenge, gone after five minutes. */
const passkeyChallengeSchema = new Schema({
  challenge: { type: String, required: true },
  type: { type: String, enum: ["register", "login"], required: true },
  userId: { type: Schema.Types.ObjectId, ref: "User", default: null },
  expiresAt: { type: Date, required: true, expires: 0 },
});

export default mongoose.models.PasskeyChallenge || mongoose.model("PasskeyChallenge", passkeyChallengeSchema);
