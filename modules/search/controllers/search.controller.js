import Movie from "../../movies/models/Movie.js";
import Sport from "../../sports/models/Sport.js";
import Gaming from "../../gaming/models/Gaming.js";
import Event from "../../event/models/Event.js";
import Train from "../../trains/models/Train.js";

const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 60;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
// Upper bound on the dated records read before upcoming ones are put first.
const SCAN_LIMIT = 100;
const QUERY_TIMEOUT_MS = 5000;

// Unapproved events stay private. Records with no status predate the field.
const PUBLIC_EVENTS = { status: { $nin: ["draft", "pending", "rejected"] } };

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const readText = (value) => (typeof value === "string" ? value.trim().slice(0, MAX_QUERY_LENGTH) : "");
const anyOf = (fields, regex) => ({ $or: fields.map((field) => ({ [field]: regex })) });

// Dates are picked and shown as Indian calendar days.
const todayInIndia = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
const startOfIndianDay = (day) => new Date(`${day}T00:00:00+05:30`);

const isValidDay = (day) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
};

/** Timed shows that are running at any point during `day`. */
const onDay = (day) => {
  const start = startOfIndianDay(day);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return {
    startDateTime: { $lt: end },
    $or: [{ endDateTime: { $gte: start } }, { startDateTime: { $gte: start } }],
  };
};

const find = (Model, clauses, sort, limit) =>
  Model.find(clauses.length ? { $and: clauses } : {})
    .sort(sort)
    .limit(limit)
    .maxTimeMS(QUERY_TIMEOUT_MS)
    .lean();

/** Upcoming first (soonest first), then completed (most recent first). */
const upcomingFirst = (items, limit) => {
  const upcoming = items.filter((item) => !item.completed).reverse();
  const completed = items.filter((item) => item.completed);
  return [...upcoming, ...completed].slice(0, limit);
};

const timedItem = (doc, today, extra) => ({
  id: String(doc._id),
  title: doc.title,
  subtitle: [doc.venue, doc.city].filter(Boolean).join(", "),
  startsAt: doc.startDateTime || null,
  completed: Boolean(doc.startDateTime) && doc.startDateTime < startOfIndianDay(today),
  ...extra,
});

const CATEGORIES = [
  {
    key: "movies",
    label: "Movies",
    // Movies carry no city, and showtimes are not stored.
    filters: [],
    async search({ regex, limit }) {
      const movies = await find(
        Movie,
        [anyOf(["name", "genre", "language"], regex)],
        { releaseDate: -1, createdAt: -1 },
        limit
      );
      return movies.map((movie) => ({
        id: String(movie._id),
        title: movie.name,
        subtitle: [movie.genre?.slice(0, 2).join(" / "), movie.language].filter(Boolean).join(" · "),
        imageUrl: movie.imageUrl || "",
      }));
    },
  },
  {
    key: "events",
    label: "Events",
    filters: ["city", "date"],
    async search({ regex, city, date, limit, today }) {
      const clauses = [PUBLIC_EVENTS];
      if (regex) clauses.push(anyOf(["title", "city", "venue", "category"], regex));
      if (city) clauses.push({ city });
      if (date) clauses.push(onDay(date));
      const events = await find(Event, clauses, { startDateTime: -1 }, SCAN_LIMIT);
      return upcomingFirst(
        events.map((event) =>
          timedItem(event, today, { imageUrl: event.bannerImage || event.imageUrl || "" })
        ),
        limit
      );
    },
  },
  {
    key: "sports",
    label: "Sports",
    filters: ["city", "date"],
    async search({ regex, city, date, limit, today }) {
      const clauses = [];
      if (regex) clauses.push(anyOf(["teamA", "teamB", "league", "sportType", "city", "venue"], regex));
      if (city) clauses.push({ city });
      if (date) clauses.push({ date });
      const matches = await find(Sport, clauses, { date: -1 }, SCAN_LIMIT);
      return upcomingFirst(
        matches.map((match) => ({
          id: String(match._id),
          title: `${match.teamA} vs ${match.teamB}`,
          subtitle: [match.venue, match.city].filter(Boolean).join(", "),
          imageUrl: match.imageUrl || "",
          startsAt: match.date,
          completed: match.date < today,
        })),
        limit
      );
    },
  },
  {
    key: "gaming",
    label: "Gaming",
    filters: ["city", "date"],
    async search({ regex, city, date, limit, today }) {
      const clauses = [];
      if (regex) clauses.push(anyOf(["title", "city", "venue", "organizer"], regex));
      if (city) clauses.push({ city });
      if (date) clauses.push(onDay(date));
      const shows = await find(Gaming, clauses, { startDateTime: -1 }, SCAN_LIMIT);
      return upcomingFirst(
        shows.map((show) => timedItem(show, today, { imageUrl: show.imageUrl || "" })),
        limit
      );
    },
  },
  {
    key: "trains",
    label: "Trains",
    // Trains run between stations; there is no city field to filter on.
    filters: ["date"],
    async search({ regex, date, limit, today }) {
      const clauses = [{ isActive: true }];
      if (regex) {
        clauses.push(anyOf(["trainName", "trainNumber", "fromStation", "toStation", "trainType"], regex));
      }
      if (date) {
        // Trains can only be booked from tomorrow.
        if (date <= today) return [];
        clauses.push({ operatingDays: WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] });
      }
      const trains = await find(Train, clauses, { trainName: 1 }, limit);
      return trains.map((train) => ({
        id: String(train._id),
        title: `${train.trainName} #${train.trainNumber}`,
        subtitle: `${train.fromStation} to ${train.toStation} · ${train.departureTime}`,
        imageUrl: train.imageUrl || "",
      }));
    },
  },
];

export const searchCatalog = async (req, res) => {
  try {
    const query = readText(req.query.q);
    const city = readText(req.query.city);
    const date = readText(req.query.date);
    const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit)) || DEFAULT_LIMIT, 1), MAX_LIMIT);

    if (date && !isValidDay(date)) {
      return res.status(400).json({ message: "date must be YYYY-MM-DD" });
    }

    const regex = query.length >= MIN_QUERY_LENGTH ? new RegExp(escapeRegex(query), "i") : null;
    const selected = [city && "city", date && "date"].filter(Boolean);
    if (!regex && !selected.length) return res.json({ groups: [] });

    // Without search text, only categories that honour every chosen filter make sense.
    const categories = regex
      ? CATEGORIES
      : CATEGORIES.filter((category) => selected.every((name) => category.filters.includes(name)));

    const params = {
      regex,
      city: city ? new RegExp(`^\\s*${escapeRegex(city)}\\s*$`, "i") : null,
      date,
      limit,
      today: todayInIndia(),
    };

    const groups = await Promise.all(
      categories.map(async (category) => ({
        category: category.key,
        label: category.label,
        unfiltered: selected.filter((name) => !category.filters.includes(name)),
        items: await category.search(params),
      }))
    );

    return res.json({ groups: groups.filter((group) => group.items.length > 0) });
  } catch (err) {
    console.error("Search failed:", err);
    return res.status(500).json({ message: "Search failed. Please try again." });
  }
};

/** Cities that actually appear on events, matches and gaming shows. */
export const getSearchCities = async (_req, res) => {
  try {
    const lists = await Promise.all([
      Event.distinct("city", PUBLIC_EVENTS),
      Sport.distinct("city"),
      Gaming.distinct("city"),
    ]);

    const cities = new Map();
    lists.flat().forEach((value) => {
      const city = typeof value === "string" ? value.trim() : "";
      if (city && !cities.has(city.toLowerCase())) cities.set(city.toLowerCase(), city);
    });

    return res.json({ cities: [...cities.values()].sort((a, b) => a.localeCompare(b)) });
  } catch (err) {
    console.error("Failed to load search cities:", err);
    return res.status(500).json({ message: "Failed to load cities" });
  }
};
