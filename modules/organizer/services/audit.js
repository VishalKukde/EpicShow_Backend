import AuditLog from "../models/AuditLog.js";

/** Writes one audit entry. Never throws: a failed log must not undo the action. */
export const audit = async ({ actor, organizationId = null, resourceType, resourceId = "", resourceLabel = "", action, before = null, after = null, meta = null }) => {
  try {
    await AuditLog.create({
      actorId: actor?.id || null,
      actorName: actor?.name || "",
      actorRole: actor?.role || "system",
      organizationId,
      resourceType,
      resourceId: String(resourceId || ""),
      resourceLabel,
      action,
      before,
      after,
      meta,
    });
  } catch (error) {
    console.error("Audit log failed:", action, error);
  }
};
