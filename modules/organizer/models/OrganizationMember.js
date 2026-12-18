import mongoose, { Schema } from "mongoose";

export const ORG_ROLES = ["owner", "manager", "event_manager", "checkin_staff", "finance_manager"];

/**
 * A user's place in one organization. Kept apart from User.role so a person can
 * belong to several organizations with a different role in each.
 */
const memberSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    role: { type: String, enum: ORG_ROLES, required: true },
    status: { type: String, enum: ["active", "disabled"], default: "active" },
    /** Listings an event manager or check-in staff member may work on. */
    listingIds: { type: [{ type: Schema.Types.ObjectId, ref: "Event" }], default: [] },
    invitedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

memberSchema.index({ organizationId: 1, userId: 1 }, { unique: true });

export default mongoose.models.OrganizationMember || mongoose.model("OrganizationMember", memberSchema);
