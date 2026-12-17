import Seat from "../models/Seat.js";
import BookedSeat from "../models/BookedSeat.js";
import {
  acquireSeatLock,
  forceReleaseSeatLocks,
  getSeatLockOwners,
  releaseSeatLocks,
} from "../services/seat-lock.service.js";
import { emitSeatLocked, emitSeatUnlocked } from "../socket/show.socket.js";
import {
  buildShowId,
  getShowIdVariants,
  normalizeString,
  toIdString,
} from "../utils/show.utils.js";
import { effectiveLayout } from "../utils/seat-layout.utils.js";
import { getTicketLimitForMembership } from "../../subscription/service/pro-perks.service.js";

const mapSeatLayoutPreview = (cinema) => {
  const layout = effectiveLayout(cinema);

  return {
    id: toIdString(cinema._id),
    name: cinema.name,
    cinemaId: cinema.cinemaId,
    seats: layout.rows.map((row) => ({
      row: row.row,
      seats: row.seats.map((seat) => ({
        id: seat.seatId,
        number: seat.number,
        price: seat.price,
        col: seat.col,
        status: "available",
      })),
    })),
  };
};

const resolveShowPayload = ({ movieId, itemId, eventId, cinemaId, showDate, showSlot }) => {
  const resolvedItemId = toIdString(itemId || eventId || movieId);
  const resolvedCinemaId = normalizeString(cinemaId);
  const resolvedShowDate = normalizeString(showDate);
  const resolvedShowSlot = normalizeString(showSlot);

  return {
    itemId: resolvedItemId,
    cinemaId: resolvedCinemaId,
    showDate: resolvedShowDate,
    showSlot: resolvedShowSlot,
    showId: buildShowId({
      itemId: resolvedItemId,
      cinemaId: resolvedCinemaId,
      showDate: resolvedShowDate,
      showSlot: resolvedShowSlot,
    }),
  };
};

export const getMovieSeatLayouts = async (_req, res) => {
  try {
    const cinemas = await Seat.find({})
      .select("name cinemaId seats customized columns aisles")
      .sort({ name: 1 })
      .lean();

    res.json({
      data: cinemas.map(mapSeatLayoutPreview),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to load movie seat layouts" });
  }
};

export const getSeatLayoutByCinemaId = async (req, res) => {
  try {
    const { cinemaId } = req.params;
    const { movieId, itemId, eventId, showDate, showSlot, userId } = req.query;

    const showContext = resolveShowPayload({
      movieId,
      itemId,
      eventId,
      cinemaId,
      showDate,
      showSlot,
    });

    if (!showContext.showId) {
      return res.status(400).json({ message: "Missing show details" });
    }

    const cinema = await Seat.findOne({ cinemaId: normalizeString(cinemaId) }).lean();

    if (!cinema) {
      return res.status(404).json({ message: "Cinema not found" });
    }

    const layout = effectiveLayout(cinema);
    const allSeatIds = layout.rows.flatMap((row) => row.seats.map((seat) => seat.seatId));

    const [bookedSeats, lockOwners] = await Promise.all([
      BookedSeat.find({ showId: { $in: getShowIdVariants(showContext.showId) } })
        .select("seatId")
        .lean(),
      getSeatLockOwners({ showId: showContext.showId, seatIds: allSeatIds }),
    ]);

    const bookedSeatIds = new Set(bookedSeats.map((seat) => normalizeString(seat.seatId)));
    const currentUserId = toIdString(userId);

    const mergedLayout = layout.rows.map((row) => ({
      row: row.row,
      columns: layout.columns,
      aisles: layout.aisles,
      seats: row.seats.map((seat) => {
        const { seatId } = seat;
        const lockOwner = lockOwners.get(seatId);

        let status = "available";
        if (bookedSeatIds.has(seatId)) {
          status = "sold";
        } else if (lockOwner && lockOwner === currentUserId) {
          status = "selected";
        } else if (lockOwner) {
          status = "locked";
        }

        return {
          id: seatId,
          number: seat.number,
          price: seat.price,
          col: seat.col,
          status,
        };
      }),
    }));

    res.json(mergedLayout);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to load seat layout" });
  }
};

export const lockSeat = async (req, res) => {
  try {
    const userId = toIdString(req.user?.id || req.body.userId || req.body.user);
    const { movieId, itemId, eventId, cinemaId, showDate, showSlot, seatId } = req.body;
    const normalizedSeatId = normalizeString(seatId);

    if (!userId) {
      return res.status(400).json({ message: "Missing user id" });
    }

    const showContext = resolveShowPayload({
      movieId,
      itemId,
      eventId,
      cinemaId,
      showDate,
      showSlot,
    });

    if (!showContext.showId || !normalizedSeatId) {
      return res.status(400).json({ message: "Missing data" });
    }

    const cinema = await Seat.findOne({ cinemaId: showContext.cinemaId }).lean();
    if (!cinema) {
      return res.status(404).json({ message: "Cinema not found" });
    }

    const allSeatIds = effectiveLayout(cinema).rows.flatMap((row) =>
      row.seats.map((seat) => seat.seatId)
    );
    if (!allSeatIds.includes(normalizedSeatId)) {
      return res.status(409).json({ message: "This seat is no longer available" });
    }
    const lockOwners = await getSeatLockOwners({
      showId: showContext.showId,
      seatIds: allSeatIds,
    });
    const currentLockedCount = allSeatIds.filter(
      (seatId) => lockOwners.get(seatId) === userId
    ).length;
    const alreadyHeldByUser = lockOwners.get(normalizedSeatId) === userId;
    const ticketLimit = getTicketLimitForMembership(req.user?.membership);

    if (!alreadyHeldByUser && currentLockedCount >= ticketLimit) {
      return res.status(400).json({
        message: `You can select a maximum of ${ticketLimit} seats with your current plan.`,
        ticketLimit,
      });
    }

    const showIdVariants = getShowIdVariants(showContext.showId);
    const alreadyBooked = await BookedSeat.exists({
      showId: { $in: showIdVariants },
      seatId: normalizedSeatId,
    });

    if (alreadyBooked) {
      return res.status(409).json({ message: "Seat already locked or booked" });
    }

    const lockResult = await acquireSeatLock({
      showId: showContext.showId,
      seatId: normalizedSeatId,
      userId,
      membership: req.user?.membership,
    });

    if (!lockResult.acquired) {
      return res.status(409).json({ message: "Seat already locked or booked" });
    }

    const bookedAfterLock = await BookedSeat.exists({
      showId: { $in: showIdVariants },
      seatId: normalizedSeatId,
    });

    if (bookedAfterLock) {
      await forceReleaseSeatLocks({
        showId: showContext.showId,
        seatIds: [normalizedSeatId],
      });

      return res.status(409).json({ message: "Seat already locked or booked" });
    }

    await emitSeatLocked({
      showId: showContext.showId,
      seatIds: [normalizedSeatId],
      userId,
      expireAt: lockResult.expireAt,
    });

    return res.json({
      success: true,
      showId: showContext.showId,
      expireAt: lockResult.expireAt,
      seatIds: [normalizedSeatId],
      ticketLimit,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to lock seat" });
  }
};

export const unlockSeat = async (req, res) => {
  try {
    const userId = toIdString(req.user?.id || req.body.userId || req.body.user);
    const { movieId, itemId, eventId, cinemaId, showDate, showSlot, seatId } = req.body;
    const seatIds = Array.isArray(seatId)
      ? seatId.map((value) => normalizeString(value)).filter(Boolean)
      : [];

    if (!userId) {
      return res.status(400).json({ message: "Missing user id" });
    }

    const showContext = resolveShowPayload({
      movieId,
      itemId,
      eventId,
      cinemaId,
      showDate,
      showSlot,
    });

    if (!showContext.showId || seatIds.length === 0) {
      return res.status(400).json({ message: "Missing or invalid data" });
    }

    const unlockedSeatIds = await releaseSeatLocks({
      showId: showContext.showId,
      seatIds,
      userId,
    });

    if (unlockedSeatIds.length > 0) {
      await emitSeatUnlocked({
        showId: showContext.showId,
        seatIds: unlockedSeatIds,
        userId,
        reason: "manual",
      });
    }

    res.json({
      success: true,
      showId: showContext.showId,
      unlockedCount: unlockedSeatIds.length,
      seatIds: unlockedSeatIds,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to unlock seats" });
  }
};
