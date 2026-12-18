import crypto from "crypto";
import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Event, { EVENT_CATEGORIES } from "../models/Event.js";
import { eventSchedule, getSales, tierKey, toEventView, venueLabel } from "../services/event.service.js";

const PUBLISH_STATUSES = ["draft", "approved"];
const MAX_TIERS = 10;

export const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const sendError = (res, error, fallback) => {
  if (!error.statusCode) console.error(error);
  res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : fallback });
};

export const text = (value, label, { required = false, max = 200 } = {}) => {
  const out = String(value ?? "").trim();
  if (required && !out) throw fail(`${label} is required`);
  if (out.length > max) throw fail(`${label} is too long (max ${max} characters)`);
  return out;
};

export const list = (value, label, max = 300) =>
  (Array.isArray(value) ? value : []).slice(0, 30).map((item) => text(item, label, { max })).filter(Boolean);

export const imagePath = (value, label) => {
  const out = text(value, label, { max: 1000 });
  if (out && !/^(https:\/\/|\/(?!\/))/.test(out)) {
    throw fail(`${label} must be an https:// link or a /assets/... path`);
  }
  return out;
};

const dateValue = (value, label) => {
  const date = new Date(value || "");
  if (Number.isNaN(date.getTime())) throw fail(`${label} is required`);
  return date;
};

export const parseTiers = (value) => {
  if (!Array.isArray(value) || !value.length) throw fail("Add at least one ticket type");
  if (value.length > MAX_TIERS) throw fail(`Up to ${MAX_TIERS} ticket types are allowed`);

  const names = new Set();
  return value.map((raw) => {
    const name = text(raw?.name, "Ticket name", { required: true, max: 40 });
    const price = Number(raw?.price);
    const totalSeats = Number(raw?.totalSeats);
    if (names.has(name.toLowerCase())) throw fail(`Two ticket types are named "${name}"`);
    names.add(name.toLowerCase());
    if (!Number.isFinite(price) || price < 1) throw fail(`${name}: price must be at least ₹1`);
    if (!Number.isInteger(totalSeats) || totalSeats < 1 || totalSeats > 100000) {
      throw fail(`${name}: quantity must be a whole number from 1 to 100000`);
    }
    return {
      key: text(raw?.key, "Ticket key", { max: 60 }) || crypto.randomBytes(6).toString("hex"),
      name,
      description: text(raw?.description, "Ticket description", { max: 200 }),
      price: Math.round(price * 100) / 100,
      totalSeats,
      availableSeats: totalSeats,
    };
  });
};

const parseEvent = (body = {}) => {
  const startDateTime = dateValue(body.startDateTime, "Start date and time");
  const endDateTime = dateValue(body.endDateTime, "End date and time");
  if (endDateTime <= startDateTime) throw fail("The event must end after it starts");
  if (!EVENT_CATEGORIES.includes(body.category)) throw fail("Choose a category");
  if (!PUBLISH_STATUSES.includes(body.status)) throw fail("Choose draft or published");

  return {
    title: text(body.title, "Title", { required: true, max: 120 }),
    description: text(body.description, "Description", { required: true, max: 5000 }),
    category: body.category,
    status: body.status,
    city: text(body.city, "City", { required: true, max: 60 }),
    venue: text(body.venue, "Venue", { required: true, max: 120 }),
    address: text(body.address, "Address", { required: true, max: 300 }),
    startDateTime,
    endDateTime,
    bannerImage: imagePath(body.bannerImage, "Banner image"),
    galleryImages: (Array.isArray(body.galleryImages) ? body.galleryImages : [])
      .slice(0, 12)
      .map((item) => imagePath(item, "Gallery image"))
      .filter(Boolean),
    organizerName: text(body.organizerName, "Organizer", { max: 120 }),
    language: text(body.language, "Language", { max: 60 }),
    ageLimit: text(body.ageLimit, "Age limit", { max: 40 }),
    lineup: list(body.lineup, "Line-up", 120),
    highlights: list(body.highlights, "Highlight"),
    rules: list(body.rules, "Rule"),
    faqs: (Array.isArray(body.faqs) ? body.faqs : [])
      .slice(0, 20)
      .map((faq) => ({
        question: text(faq?.question, "Question", { max: 200 }),
        answer: text(faq?.answer, "Answer", { max: 1000 }),
      }))
      .filter((faq) => faq.question && faq.answer),
    isFeatured: Boolean(body.isFeatured),
    bookingOpen: body.bookingOpen !== false,
    ticketTypes: parseTiers(body.ticketTypes),
  };
};

export const slugFor = (title) =>
  `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "event"}-${crypto
    .randomBytes(3)
    .toString("hex")}`;

const findEvent = async (id) => {
  const event = mongoose.isValidObjectId(id) ? await Event.findById(id) : null;
  if (!event) throw fail("Event not found", 404);
  return event;
};

const adminView = (event, sales) => {
  const sold = sales.get(String(event._id));
  return {
    ...toEventView(event, sales),
    sold: sold?.tickets || 0,
    revenue: Number((sold?.revenue || 0).toFixed(2)),
    bookingCount: sold?.bookings || 0,
  };
};

export const listAdminEvents = async (req, res) => {
  try {
    // Organizer listings join this screen once they have passed review; before
    // that they may be incomplete drafts and live in Listing Approvals instead.
    const events = await Event.find({
      lifecycle: { $nin: ["draft", "submitted", "under_review", "changes_requested", "rejected", "archived"] },
    })
      .sort({ startDateTime: -1 })
      .lean();
    const sales = await getSales(events.map((event) => event._id));
    res.json({ events: events.map((event) => adminView(event, sales)), categories: EVENT_CATEGORIES });
  } catch (error) {
    sendError(res, error, "Failed to load events");
  }
};

export const createAdminEvent = async (req, res) => {
  try {
    const data = parseEvent(req.body);
    if (data.startDateTime <= new Date()) throw fail("The start date must be in the future");

    const event = await Event.create({ ...data, slug: slugFor(data.title), organizerId: req.user.id });
    res.status(201).json(adminView(event.toObject(), new Map()));
  } catch (error) {
    sendError(res, error, "Failed to create the event");
  }
};

/**
 * Saves edits to an event that may already have sold tickets: sold tiers cannot
 * be removed or shrunk below their sales, and issued tickets follow a reschedule.
 * Shared with the organizer listing flow. Returns how many bookings were moved.
 */
export const saveEventChanges = async (event, data) => {
  const id = String(event._id);
  const sold = (await getSales([id])).get(id);

  for (const tier of event.ticketTypes) {
    const count = sold?.tiers.get(tierKey(tier)) || 0;
    if (!count) continue;
    const next = (data.ticketTypes || []).find((item) => item.key === tierKey(tier));
    if (!next) throw fail(`"${tier.name}" has ${count} sold tickets and cannot be removed`, 409);
    if (next.totalSeats < count) {
      throw fail(`"${tier.name}" already sold ${count} tickets; the quantity cannot go below that`, 409);
    }
  }

  const before = { ...eventSchedule(event), cinemaId: venueLabel(event) };
  event.set(data);
  await event.save();
  const after = { ...eventSchedule(event), cinemaId: venueLabel(event) };

  // Tickets already issued follow the event when it is rescheduled or moved.
  if (before.date !== after.date || before.slot !== after.slot || before.cinemaId !== after.cinemaId) {
    const result = await Booking.updateMany(
      { showType: "event", itemId: id, status: { $in: ["pending", "paid"] } },
      { $set: after }
    );
    return result.modifiedCount;
  }
  return 0;
};

export const updateAdminEvent = async (req, res) => {
  try {
    const event = await findEvent(req.params.id);
    const data = parseEvent(req.body);
    const id = String(event._id);

    // An organizer listing is published and hidden only through its approval
    // lifecycle, never by this form's draft/published switch.
    if (event.lifecycle) data.status = event.status;

    const movedBookings = await saveEventChanges(event, data);

    res.json({ ...adminView(event.toObject(), await getSales([id])), movedBookings });
  } catch (error) {
    sendError(res, error, "Failed to save the event");
  }
};

export const deleteAdminEvent = async (req, res) => {
  try {
    const event = await findEvent(req.params.id);
    const sold = await Booking.exists({
      showType: "event",
      itemId: String(event._id),
      paymentId: { $ne: null },
    });
    if (sold) {
      throw fail(
        "Tickets have been sold for this event, so it cannot be deleted. Switch it to Draft to hide it.",
        409
      );
    }

    await event.deleteOne();
    res.json({ success: true });
  } catch (error) {
    sendError(res, error, "Failed to delete the event");
  }
};
