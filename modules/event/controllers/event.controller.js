import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Event from "../models/Event.js";
import { getSales, toEventView } from "../services/event.service.js";

export const getEvents = async (req, res) => {
  try {
    const events = await Event.find({ status: "approved" }).sort({ startDateTime: 1 }).lean();
    const sales = await getSales(events.map((event) => event._id));
    res.json(events.map((event) => toEventView(event, sales)));
  } catch (err) {
    console.error("Failed to fetch events:", err);
    res.status(500).json({ message: "Failed to fetch events" });
  }
};

export const getEventById = async (req, res) => {
  try {
    const { id } = req.params;
    const event = mongoose.isValidObjectId(id) ? await Event.findById(id).lean() : null;
    // An unpublished event stays readable only for the tickets already sold for it.
    const visible =
      event &&
      (event.status === "approved" ||
        (await Booking.exists({ showType: "event", itemId: id, paymentId: { $ne: null } })));
    if (!visible) return res.status(404).json({ message: "Event not found" });

    res.json(toEventView(event, await getSales([event._id])));
  } catch (err) {
    console.error("Failed to fetch event:", err);
    res.status(500).json({ message: "Failed to fetch event" });
  }
};
