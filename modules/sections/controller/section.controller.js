import SectionSetting from "../model/SectionSetting.js";
import ShowAlert from "../../alerts/models/ShowAlert.js";
import { sendLaunchAlerts } from "../../alerts/services/show-alert.service.js";

// section key -> ShowAlert category used for "notify me when it goes live"
const LAUNCH_CATEGORY = { sports: "sport", movies: "movie", gaming: "gaming", events: "event" };
import {
  SECTION_KEYS,
  SECTION_LABELS,
  HERO_STYLES,
  HIDEABLE_SECTIONS,
  resolveHeroStyle,
  getSectionList,
  invalidateSectionCache,
} from "../service/section.service.js";

/** Public: used by the storefront to decide whether booking is open. */
export const getPublicSections = async (req, res) => {
  try {
    const sections = await getSectionList();
    return res.json({ sections });
  } catch (error) {
    console.error("getPublicSections error:", error);
    // Never block the storefront because settings could not be read.
    return res.json({
      sections: SECTION_KEYS.map((key) => ({
        key,
        label: SECTION_LABELS[key],
        live: true,
        bookingEnabled: true,
        message: "",
        heroStyle: resolveHeroStyle(key, ""),
        updatedAt: null,
      })),
    });
  }
};

export const getAdminSections = async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    const [sections, counts] = await Promise.all([
      getSectionList({ fresh: true }),
      ShowAlert.aggregate([
        { $match: { type: "launch", notifiedAt: null } },
        { $group: { _id: "$category", count: { $sum: 1 } } },
      ]),
    ]);
    const waiting = Object.fromEntries(counts.map((c) => [c._id, c.count]));
    return res.json({
      success: true,
      sections: sections.map((section) => ({ ...section, waitingForLaunch: waiting[LAUNCH_CATEGORY[section.key]] || 0 })),
    });
  } catch (error) {
    console.error("getAdminSections error:", error);
    return res.status(500).json({ message: "Failed to load section settings" });
  }
};

export const updateSection = async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ message: "Access denied. Admin role required." });
    }

    const key = String(req.params.key || "").toLowerCase();
    if (!SECTION_KEYS.includes(key)) {
      return res.status(400).json({ message: "Unknown section" });
    }

    const update = { updatedBy: req.user.id };

    if (req.body?.live !== undefined) {
      if (typeof req.body.live !== "boolean" || !HIDEABLE_SECTIONS.includes(key)) {
        return res.status(400).json({ message: "This section can't be hidden" });
      }
      update.live = req.body.live;
    }

    if (typeof req.body?.bookingEnabled === "boolean") {
      update.bookingEnabled = req.body.bookingEnabled;
    }
    if (typeof req.body?.message === "string") {
      update.message = req.body.message.trim().slice(0, 300);
    }

    if (req.body?.heroStyle !== undefined) {
      if (!HERO_STYLES[key]?.includes(req.body.heroStyle)) {
        return res.status(400).json({ message: "Unknown hero style for this section" });
      }
      update.heroStyle = req.body.heroStyle;
    }

    const before = await SectionSetting.findOne({ key }).select("live").lean();
    const doc = await SectionSetting.findOneAndUpdate(
      { key },
      { $set: update, $setOnInsert: { key } },
      { new: true, upsert: true }
    ).lean();

    invalidateSectionCache();

    // Going live: tell everyone who asked to be notified. Sent in the background.
    if (before?.live === false && doc.live !== false) {
      sendLaunchAlerts(LAUNCH_CATEGORY[key]).catch((error) => console.error("Launch alerts failed:", error));
    }

    return res.json({
      success: true,
      section: {
        key: doc.key,
        label: SECTION_LABELS[doc.key],
        live: doc.live !== false,
        bookingEnabled: doc.bookingEnabled !== false,
        message: doc.message || "",
        heroStyle: resolveHeroStyle(doc.key, doc.heroStyle),
        updatedAt: doc.updatedAt || null,
      },
    });
  } catch (error) {
    console.error("updateSection error:", error);
    return res.status(500).json({ message: "Failed to update section" });
  }
};
