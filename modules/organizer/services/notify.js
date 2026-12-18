import User from "../../user/model/User.js";
import OrganizationMember from "../models/OrganizationMember.js";
import { notifyUser } from "../../alerts/services/message.service.js";

const send = (userIds, { title, message, key, path }) =>
  Promise.all(
    userIds.map((userId) =>
      notifyUser({ userId, type: "marketplace", title, message, dedupeKey: `mp:${key}`, path }).catch((error) =>
        console.error("Marketplace notification failed:", error)
      )
    )
  );

/** Notifies an organization's team. `roles` narrows it; the default is owner and managers. */
export const notifyOrganization = async (organizationId, payload, roles = ["owner", "manager"]) => {
  const members = await OrganizationMember.find({ organizationId, status: "active", role: { $in: roles } })
    .select("userId")
    .lean();
  await send(members.map((member) => member.userId), { path: "/organizer", ...payload });
};

export const notifyAdmins = async (payload) => {
  const admins = await User.find({ role: "admin", status: "Active" }).select("_id").lean();
  await send(admins.map((admin) => admin._id), { path: "/admin", ...payload });
};

export const notifyOne = (userId, payload) => send([userId], { path: "/organizer", ...payload });
