import mongoose from "mongoose";
import Movie from "../../movies/models/Movie.js";
import Gaming from "../../gaming/models/Gaming.js";
import Sport from "../../sports/models/Sport.js";
import { buildShowId, getShowStartTime, toIdString } from "../../movies/utils/show.utils.js";
import ShowAlert from "../models/ShowAlert.js";
import { isSectionLive } from "../../sections/service/section.service.js";

// "Tell me when this section goes live" is about the whole section, not one show.
// alert category -> section key
const LAUNCH_SECTIONS = { sport: "sports", movie: "movies", gaming: "gaming", event: "events" };

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const sendError = (res, error) => {
  if (!error.statusCode) console.error("Alert request failed:", error);
  res
    .status(error.statusCode || 500)
    .json({ message: error.statusCode ? error.message : "Could not update the alert" });
};

// Which subscription a request is about.
const resolveTarget = (userId, input = {}) => {
  const { type, category, cinemaId, date, slot } = input;
  const itemId = toIdString(input.itemId).toLowerCase();

  if (type === "launch") {
    const section = LAUNCH_SECTIONS[category];
    if (!section || itemId !== section) throw fail("Invalid alert details");
    return {
      _id: `${userId}|launch|${category}|${section}`,
      type,
      category,
      itemId: section,
      showId: null,
    };
  }

  const allowed =
    (type === "release" && category === "movie") ||
    (type === "soldout" && ["movie", "sport", "gaming"].includes(category));
  if (!allowed || !mongoose.isValidObjectId(itemId)) throw fail("Invalid alert details");

  let showId = null;
  if (type === "soldout" && category === "movie") {
    showId = buildShowId({ itemId, cinemaId, showDate: date, showSlot: slot });
    if (!showId) throw fail("Missing show details");
  }

  return {
    _id: `${userId}|${type}|${category}|${showId || itemId}`,
    type,
    category,
    itemId,
    showId,
    date,
    slot,
  };
};

// Only an existing, upcoming show or release can be subscribed to.
const assertStillAhead = async ({ type, category, itemId, date, slot }) => {
  if (type === "launch") {
    if (await isSectionLive(LAUNCH_SECTIONS[category])) throw fail("This section is already live");
    return;
  }

  const now = new Date();
  let startsAt = null;

  if (category === "movie") {
    const movie = await Movie.findById(itemId).select("releaseDate").lean();
    if (!movie) throw fail("Movie not found", 404);
    startsAt = type === "release" ? movie.releaseDate : getShowStartTime(date, slot);
  } else if (category === "gaming") {
    const gaming = await Gaming.findById(itemId).select("startDateTime").lean();
    if (!gaming) throw fail("Gaming show not found", 404);
    startsAt = gaming.startDateTime;
  } else {
    const sport = await Sport.findById(itemId).select("date time hidden").lean();
    if (!sport || sport.hidden) throw fail("Match not found", 404);
    startsAt = getShowStartTime(sport.date, sport.time);
  }

  if (!startsAt || startsAt <= now) {
    throw fail(type === "release" ? "This movie has already released" : "This show has started");
  }
};

export const getAlertStatus = async (req, res) => {
  try {
    const { _id } = resolveTarget(req.user.id, req.query);
    const subscribed = await ShowAlert.exists({ _id, notifiedAt: null });
    res.json({ subscribed: Boolean(subscribed) });
  } catch (error) {
    sendError(res, error);
  }
};

export const subscribeAlert = async (req, res) => {
  try {
    const target = resolveTarget(req.user.id, req.body);
    await assertStillAhead(target);

    const { _id, type, category, itemId, showId } = target;
    await ShowAlert.updateOne(
      { _id },
      {
        $set: { notifiedAt: null },
        $setOnInsert: { user: req.user.id, type, category, itemId, showId },
      },
      { upsert: true }
    );
    res.json({ subscribed: true });
  } catch (error) {
    sendError(res, error);
  }
};

export const unsubscribeAlert = async (req, res) => {
  try {
    const { _id } = resolveTarget(req.user.id, req.body);
    await ShowAlert.deleteOne({ _id });
    res.json({ subscribed: false });
  } catch (error) {
    sendError(res, error);
  }
};
