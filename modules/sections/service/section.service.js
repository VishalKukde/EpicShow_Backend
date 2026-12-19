import SectionSetting from "../model/SectionSetting.js";

/** Sections an admin can switch off. */
export const SECTION_KEYS = ["movies", "sports", "gaming", "events"];

export const SECTION_LABELS = {
  movies: "Movies",
  sports: "Sports",
  gaming: "Gaming",
  events: "Events",
};

/** Hero designs an admin can pick per section. The first entry is the default. */
export const HERO_STYLES = {
  sports: ["stadium", "classic", "floodlights", "scoreboard"],
  movies: ["beams", "classic", "spotlight", "marquee"],
  events: ["beams", "classic", "spotlight", "marquee"],
  gaming: ["beams", "classic", "spotlight", "marquee"],
};

export const defaultHeroStyle = (key) => HERO_STYLES[key]?.[0] ?? "";

export const resolveHeroStyle = (key, value) =>
  HERO_STYLES[key]?.includes(value) ? value : defaultHeroStyle(key);

export const DEFAULT_DISABLED_MESSAGE =
  "Booking for this section isn't open right now. Please check back soon.";

export const COMING_SOON_MESSAGE = "IPL 2027 fixtures will go live soon.";

/** Sections an admin can hide behind a "coming soon" page. */
export const HIDEABLE_SECTIONS = ["movies", "sports", "gaming", "events"];

/** What customers are told when a hidden section is opened (e.g. from an old booking link). */
export const comingSoonMessage = (key) =>
  key === "sports" ? COMING_SOON_MESSAGE : `${SECTION_LABELS[key] || "This section"} is coming soon.`;

// Small cache so the booking guards don't hit MongoDB on every request.
const CACHE_TTL_MS = 10_000;
let cache = { at: 0, map: null };

export const invalidateSectionCache = () => {
  cache = { at: 0, map: null };
};

const toMap = (docs) => {
  const map = new Map();
  SECTION_KEYS.forEach((key) => {
    map.set(key, { key, live: true, bookingEnabled: true, message: "", heroStyle: defaultHeroStyle(key), updatedAt: null });
  });
  docs.forEach((doc) => {
    if (!SECTION_KEYS.includes(doc.key)) return;
    map.set(doc.key, {
      key: doc.key,
      live: doc.live !== false,
      bookingEnabled: doc.bookingEnabled !== false,
      message: doc.message || "",
      heroStyle: resolveHeroStyle(doc.key, doc.heroStyle),
      updatedAt: doc.updatedAt || null,
    });
  });
  return map;
};

/** All sections, defaults filled in for any that were never saved. */
export const getSectionMap = async ({ fresh = false } = {}) => {
  if (!fresh && cache.map && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.map;
  }

  const docs = await SectionSetting.find({ key: { $in: SECTION_KEYS } }).lean();
  const map = toMap(docs);
  cache = { at: Date.now(), map };
  return map;
};

export const getSectionList = async (options) => {
  const map = await getSectionMap(options);
  return SECTION_KEYS.map((key) => ({
    ...map.get(key),
    label: SECTION_LABELS[key],
  }));
};

export const isSectionBookingEnabled = async (key) => {
  const map = await getSectionMap();
  return map.get(key)?.bookingEnabled !== false;
};

export const isSectionLive = async (key) => {
  const map = await getSectionMap();
  return map.get(key)?.live !== false;
};

export const getSectionMessage = async (key) => {
  const map = await getSectionMap();
  return map.get(key)?.message || DEFAULT_DISABLED_MESSAGE;
};
