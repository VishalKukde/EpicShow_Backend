// Turns what the organizer typed into a listing document: one common shape plus
// a validated, category-specific `details` block.
import mongoose from "mongoose";
import { EVENT_CATEGORIES } from "../../event/models/Event.js";
import Movie from "../../movies/models/Movie.js";
import { fail, text, list, imagePath, parseTiers } from "../../event/controllers/admin-event.controller.js";

export const LISTING_KINDS = ["event", "sports", "gaming", "movie"];

const KIND_CATEGORY = { sports: "sports", gaming: "gaming", movie: "screening" };

const oneOf = (value, allowed, label) => {
  if (!allowed.includes(value)) throw fail(`${label} must be one of: ${allowed.join(", ")}`);
  return value;
};

const optionalDate = (value, label, strict) => {
  if (!value) {
    if (strict) throw fail(`${label} is required`);
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw fail(`${label} is not a valid date`);
  return date;
};

const whole = (value, label, { min = 0, max = 1_000_000 } = {}) => {
  if (value === "" || value === undefined || value === null) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw fail(`${label} must be a whole number from ${min} to ${max}`);
  }
  return number;
};

const KIND_DETAILS = {
  event: (d, strict) => ({
    eventType: text(d.eventType, "Event type", { max: 60, required: strict }),
    performer: text(d.performer, "Performer or host", { max: 120 }),
    info: text(d.info, "Event information", { max: 2000 }),
  }),

  sports: (d, strict) => {
    const teams = list(d.teams, "Team", 80);
    if (strict && teams.length < 2) throw fail("Add at least two teams or participants");
    return {
      sportType: text(d.sportType, "Sport", { max: 40, required: strict }),
      tournament: text(d.tournament, "Tournament or league", { max: 120 }),
      matchFormat: text(d.matchFormat, "Match format", { max: 60 }),
      teams,
      entryRules: text(d.entryRules, "Entry rules", { max: 1000 }),
    };
  },

  gaming: (d, strict) => ({
    game: text(d.game, "Game title", { max: 80, required: strict }),
    tournamentFormat: text(d.tournamentFormat, "Tournament format", { max: 80 }),
    participation: oneOf(d.participation || "solo", ["solo", "team"], "Participation"),
    registrationLimit: whole(d.registrationLimit, "Registration limit", { min: 1 }),
    online: Boolean(d.online),
    joinInfo: text(d.joinInfo, "Venue or online joining details", { max: 500 }),
    prize: text(d.prize, "Prize information", { max: 300 }),
  }),

  movie: (d, strict) => ({
    movieId: strict || d.movieId ? String(d.movieId || "") : "",
    theatre: text(d.theatre, "Theatre", { max: 120, required: strict }),
    screen: text(d.screen, "Screen or auditorium", { max: 40 }),
    language: text(d.language, "Language", { max: 40 }),
    format: text(d.format, "Format", { max: 20 }),
    showtimes: list(d.showtimes, "Showtime", 40),
  }),
};

/**
 * Validates a listing payload. With strict=false (saving a draft) only the
 * title and anything already typed is checked; strict=true is the full
 * pre-submission check.
 */
export const parseListing = async (body = {}, { strict = false } = {}) => {
  const kind = oneOf(body.listingType || "event", LISTING_KINDS, "Listing type");
  const start = optionalDate(body.startDateTime, "Start date and time", strict);
  const end = optionalDate(body.endDateTime, "End date and time", strict);
  if (start && end && end <= start) throw fail("The listing must end after it starts");
  if (strict && start <= new Date()) throw fail("The start date must be in the future");

  // Events pick their own category; the other kinds have a fixed one.
  const category = KIND_CATEGORY[kind] || body.category;
  if (kind === "event" && (strict || body.category) && !EVENT_CATEGORIES.includes(category)) {
    throw fail("Choose an event category");
  }

  const details = KIND_DETAILS[kind](body.details || {}, strict);
  if (kind === "movie" && details.movieId) {
    // Screenings point at the admin-managed catalogue; they never create movies.
    const movie = mongoose.isValidObjectId(details.movieId)
      ? await Movie.findById(details.movieId).select("name").lean()
      : null;
    if (!movie) throw fail("Choose a movie from the EpicShow catalogue");
    details.movieName = movie.name;
  }

  const opens = optionalDate(body.bookingOpensAt, "Bookings open", false);
  const closes = optionalDate(body.bookingClosesAt, "Bookings close", false);
  if (opens && closes && closes <= opens) throw fail("Bookings must close after they open");
  const publishAt = optionalDate(body.publishAt, "Publish date", false);

  const hasTiers = Array.isArray(body.ticketTypes) && body.ticketTypes.length > 0;

  return {
    listingType: kind,
    category: EVENT_CATEGORIES.includes(category) ? category : "other",
    title: text(body.title, "Title", { required: true, max: 120 }),
    description: text(body.description, "Description", { required: strict, max: 5000 }),
    city: text(body.city, "City", { required: strict, max: 60 }),
    venue: text(body.venue, "Venue", { required: strict, max: 120 }),
    address: text(body.address, "Address", { required: strict, max: 300 }),
    startDateTime: start,
    endDateTime: end,
    bannerImage: imagePath(body.bannerImage, "Banner image"),
    galleryImages: (Array.isArray(body.galleryImages) ? body.galleryImages : [])
      .slice(0, 12)
      .map((item) => imagePath(item, "Gallery image"))
      .filter(Boolean),
    trailerUrl: imagePath(body.trailerUrl, "Trailer link"),
    organizerName: text(body.organizerName, "Organizer", { max: 120 }),
    language: text(body.language, "Language", { max: 60 }),
    ageLimit: text(body.ageLimit, "Age limit", { max: 40 }),
    lineup: list(body.lineup, "Line-up", 120),
    highlights: list(body.highlights, "Highlight"),
    rules: list(body.rules, "Rule"),
    faqs: (Array.isArray(body.faqs) ? body.faqs : [])
      .slice(0, 20)
      .map((faq) => ({ question: text(faq?.question, "Question", { max: 200 }), answer: text(faq?.answer, "Answer", { max: 1000 }) }))
      .filter((faq) => faq.question && faq.answer),
    refundPolicy: text(body.refundPolicy, "Refund policy", { max: 3000, required: strict }),
    terms: text(body.terms, "Terms and conditions", { max: 5000 }),
    supportContact: text(body.supportContact, "Support contact", { max: 200 }),
    bookingOpensAt: opens,
    bookingClosesAt: closes,
    publishAt,
    bookingOpen: body.bookingOpen !== false,
    details,
    ticketTypes: strict || hasTiers ? parseTiers(body.ticketTypes) : [],
  };
};

/** Normalised view of the fields an admin can require reapproval for. */
const comparable = (value) => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === "availableSeats" || key === "_id" || key === "__v") continue;
      out[key] = comparable(value[key]);
    }
    return out;
  }
  return value ?? "";
};

const tiersOf = (list) => (list || []).map((t) => ({ key: t.key, name: t.name, description: t.description || "", price: t.price, totalSeats: t.totalSeats }));

export const changedFields = (current, next, fields) =>
  fields.filter((field) => {
    const a = field === "ticketTypes" ? tiersOf(current[field]) : current[field];
    const b = field === "ticketTypes" ? tiersOf(next[field]) : next[field];
    return JSON.stringify(comparable(a)) !== JSON.stringify(comparable(b));
  });
