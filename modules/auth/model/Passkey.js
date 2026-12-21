import mongoose, { Schema } from "mongoose";

/** A fingerprint or face sign-in registered on one device. Only the public half of the key is ever stored. */
const passkeySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    credentialId: { type: String, required: true, unique: true },
    publicKey: { type: Buffer, required: true },
    counter: { type: Number, default: 0 },
    transports: { type: [String], default: [] },
    /** The site it was made for; a passkey only works there. */
    rpId: { type: String, required: true },
    name: { type: String, default: "This device" },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.models.Passkey || mongoose.model("Passkey", passkeySchema);
