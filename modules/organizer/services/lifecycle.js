// The listing state machine. Every change of state goes through moveListing,
// which checks the transition and writes it with a compare-and-set, so neither
// a crafted request nor two people acting at once can skip a step.
import Event from "../../event/models/Event.js";
import { fail } from "./access.js";

const LIVE_STATUS = {
  published: "approved",
  completed: "approved",
  submitted: "pending",
  under_review: "pending",
  rejected: "rejected",
};

/** What the public side sees for each lifecycle state. Only published listings are "approved". */
export const statusFor = (lifecycle) => LIVE_STATUS[lifecycle] || "draft";

const goLive = (event) =>
  event.publishAt && new Date(event.publishAt).getTime() > Date.now() ? "scheduled" : "published";

const RULES = {
  submit: { from: ["draft", "changes_requested", "rejected"], to: "submitted" },
  start_review: { from: ["submitted"], to: "under_review" },
  approve: { from: ["submitted", "under_review"], to: goLive },
  reject: { from: ["submitted", "under_review"], to: "rejected" },
  request_changes: { from: ["submitted", "under_review"], to: "changes_requested" },
  disable: { from: ["published", "scheduled"], to: "disabled" },
  enable: { from: ["disabled"], to: goLive },
  cancel: { from: ["published", "scheduled", "disabled"], to: "cancelled" },
  archive: { from: ["draft", "rejected", "changes_requested", "completed", "cancelled"], to: "archived" },
  publish: { from: ["scheduled"], to: "published" },
  complete: { from: ["published"], to: "completed" },
};

export const LIFECYCLE_ACTIONS = Object.keys(RULES);

export const canMove = (lifecycle, action) => Boolean(RULES[action]?.from.includes(lifecycle));

const pretty = (value) => String(value || "").replace(/_/g, " ");

/**
 * Moves a listing to its next state. `set` carries extra fields to write in the
 * same update. Returns the updated document.
 */
export const moveListing = async (event, action, actor, { comment = "", set = {}, unset = null } = {}) => {
  const rule = RULES[action];
  if (!rule) throw fail("Unknown listing action");
  if (!rule.from.includes(event.lifecycle)) {
    throw fail(`A ${pretty(event.lifecycle)} listing cannot be moved with "${pretty(action)}"`, 409);
  }

  const to = typeof rule.to === "function" ? rule.to(event) : rule.to;
  const now = new Date();
  const history = [];
  // Approval and publication are separate facts; record both.
  if (action === "approve") {
    history.push({ action: "approve", from: event.lifecycle, to: "approved" });
    history.push({ action: to === "scheduled" ? "schedule" : "publish", from: "approved", to });
  } else {
    history.push({ action, from: event.lifecycle, to });
  }

  const update = {
    $set: { lifecycle: to, status: statusFor(to), ...set },
    $push: {
      reviewHistory: {
        $each: history.map((entry) => ({
          ...entry,
          by: actor?.id || null,
          byName: actor?.name || "System",
          role: actor?.role || "system",
          comment,
          at: now,
        })),
      },
    },
  };
  if (unset) update.$unset = unset;

  const updated = await Event.findOneAndUpdate({ _id: event._id, lifecycle: event.lifecycle }, update, { new: true });
  if (!updated) throw fail("This listing was just changed by someone else. Reload and try again.", 409);
  return updated;
};
