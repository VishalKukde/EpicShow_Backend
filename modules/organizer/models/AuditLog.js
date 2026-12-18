import mongoose, { Schema } from "mongoose";

/** Append-only record of sensitive admin and organizer actions. */
const auditLogSchema = new Schema(
  {
    actorId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    actorName: { type: String, default: "" },
    /** "admin", "system", or the actor's organization role. */
    actorRole: { type: String, default: "" },
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", default: null, index: true },
    resourceType: { type: String, required: true, index: true },
    resourceId: { type: String, default: "" },
    resourceLabel: { type: String, default: "" },
    action: { type: String, required: true, index: true },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    meta: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

auditLogSchema.index({ createdAt: -1 });

export default mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema);
