import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import Sport from "../models/Sport.js";
import SportBooking from "../models/Booking.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const dataPath = path.join(__dirname, "../data/sports.json");
const teamPlayersPath = path.join(__dirname, "../data/teamPlayer.json");

const loadSeedSports = async () => {
  try {
    const raw = await fs.readFile(dataPath, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const loadTeamPlayers = async () => {
  try {
    const raw = await fs.readFile(teamPlayersPath, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const seedSportsIfEmpty = async () => {
  try {
    const count = await Sport.countDocuments();
    if (count > 0) return;
    const seed = await loadSeedSports();
    if (!seed.length) return;
    const cleanSeed = seed.map(({ _id, ...item }) => item);
    await Sport.insertMany(cleanSeed, { ordered: false });
  } catch (err) {
    console.error("Failed to seed sports DB:", err.message);
  }
};

export const getSports = async (_req, res) => {
  try {
    await seedSportsIfEmpty();
    const sports = await Sport.find({ hidden: { $ne: true } }).sort({ createdAt: -1 });
    res.json(sports);
  } catch (err) {
    console.error("Failed to fetch sports.:", err);
    res.status(500).json({ message: "Failed to fetch sports." });
  }
};

// Admin: every match, hidden ones included.
export const getAllSportsForAdmin = async (_req, res) => {
  try {
    res.json(await Sport.find().sort({ createdAt: -1 }));
  } catch (err) {
    console.error("Failed to fetch sports for admin:", err);
    res.status(500).json({ message: "Failed to fetch sports." });
  }
};

export const getSportById = async (req, res) => {
  try {
    const sport = await Sport.findById(req.params.id);
    if (!sport || sport.hidden) {
      return res.status(404).json({ message: "Sport match not found" });
    }
    res.json(sport);
  } catch (err) {
    res.status(404).json({ message: "Sport match not found" });
  }
};

export const getTeamPlayers = async (_req, res) => {
  try {
    const teams = await loadTeamPlayers();
    res.json(teams);
  } catch (err) {
    console.error("Failed to fetch team players.:", err);
    res.status(500).json({ message: "Failed to fetch team players." });
  }
};

export const createSport = async (req, res) => {
  try {
    const payload = req.body;
    const items = Array.isArray(payload) ? payload : [payload];
    const created = await Sport.insertMany(items, { ordered: true });
    return res.status(201).json(Array.isArray(payload) ? created : created[0]);
  } catch (err) {
    const invalid = err.name === "ValidationError" || err.name === "CastError";
    if (!invalid) console.error("Failed to create sport event:", err);
    return res.status(invalid ? 400 : 500).json({ message: invalid ? err.message : "Failed to create sport event" });
  }
};

export const deleteSport = async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await Sport.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ message: "Sport event not found" });
    }
    return res.json({ message: "Sport event deleted successfully from database", id });
  } catch (err) {
    const invalid = err.name === "ValidationError" || err.name === "CastError";
    if (!invalid) console.error("Failed to delete sport event:", err);
    return res.status(invalid ? 400 : 500).json({ message: invalid ? err.message : "Failed to delete sport event" });
  }
};

const EDITABLE_FIELDS = [
  "sportType", "league", "matchNo", "teamA", "teamB", "date", "time",
  "venue", "venueId", "city", "imageUrl", "description",
];

/** Admin edit: details, schedule and ticket prices. Moving the date or venue also updates tickets already sold. */
export const updateSport = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const sport = await Sport.findById(id);
    if (!sport) return res.status(404).json({ message: "Sport event not found" });

    for (const key of EDITABLE_FIELDS) {
      if (body[key] === undefined) continue;
      const value = typeof body[key] === "string" ? body[key].trim() : body[key];
      if (["league", "teamA", "teamB", "date", "venue", "city"].includes(key) && !value) {
        return res.status(400).json({ message: `${key} cannot be empty` });
      }
      sport[key] = value;
    }

    if (body.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(sport.date)) {
      return res.status(400).json({ message: "Date must be in YYYY-MM-DD format" });
    }

    if (body.hidden !== undefined) {
      if (typeof body.hidden !== "boolean") {
        return res.status(400).json({ message: "hidden must be true or false" });
      }
      sport.hidden = body.hidden;
    }

    if (body.prices && typeof body.prices === "object") {
      for (const tier of ["standard", "premium", "vip"]) {
        if (body.prices[tier] === undefined) continue;
        const price = Number(body.prices[tier]);
        if (!Number.isFinite(price) || price < 0) {
          return res.status(400).json({ message: `Invalid ${tier} price` });
        }
        sport.prices[tier] = price;
      }
    }

    await sport.save();

    // Keep sold tickets in step with a rescheduled or relocated match.
    const synced = await SportBooking.updateMany(
      { matchId: String(sport._id) },
      {
        $set: {
          "schedule.date": sport.date,
          "schedule.time": sport.time,
          "venue.name": sport.venue,
          "venue.city": sport.city,
          "teams.teamA": sport.teamA,
          "teams.teamB": sport.teamB,
          league: sport.league,
          matchNo: sport.matchNo,
        },
      }
    );

    return res.json({ sport, bookingsUpdated: synced.modifiedCount ?? 0 });
  } catch (err) {
    const invalid = err.name === "ValidationError" || err.name === "CastError";
    if (!invalid) console.error("Failed to update sport event:", err);
    return res.status(invalid ? 400 : 500).json({ message: invalid ? err.message : "Failed to update sport event" });
  }
};
