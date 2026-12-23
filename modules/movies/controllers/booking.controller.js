import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import Movie from "../models/Movie.js";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import BookedSeat from "../models/BookedSeat.js";
import CheckIn from "../../organizer/models/CheckIn.js";
import User from "../../user/model/User.js";
import RewardTransaction from "../../wallet/model/RewardTransaction.js";
import { emitSeatUnlocked } from "../socket/show.socket.js";
import { getShowStartTime, toIdString } from "../utils/show.utils.js";
import FoodOrder from "../../food/models/FoodOrder.js";
import { announceFoodCancelled, cancelFoodOrderForBooking, serializeFoodOrder } from "../../food/services/food-order.service.js";
import mongoose from "mongoose";
import { emitAppEvent } from "../../../utils/appEvents.js";

const createHttpError = (message, statusCode) =>
  Object.assign(new Error(message), { statusCode });

export const getBooking = async (req, res) => {
  try {
    const booking = await Booking.findOne({
      _id: req.params.id,
      userId: req.user.id,
    });

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    const showDateTime = getShowStartTime(booking.date, booking.slot);

    const now = new Date();
    const EXPIRE_ELIGIBLE = ["pending", "paid"];

    // ✅ Mark as expired if past
    if (
      showDateTime &&
      showDateTime < now &&
      EXPIRE_ELIGIBLE.includes(booking.status)
    ) {
      booking.status = "expired";
      await booking.save();
    }

    // A booking can also carry a payment that was returned to the wallet, so
    // prefer the one the booking was actually paid with.
    const payment =
      (booking.paymentId &&
        (await Payment.findOne({ bookingId: booking._id, paymentId: booking.paymentId }))) ||
      (await Payment.findOne({ bookingId: booking._id }));

    const foodOrder = booking.foodOrderId ? await FoodOrder.findOne({ bookingId: booking._id }).lean() : null;

    res.json({
      booking,
      payment,
      foodOrder: foodOrder ? serializeFoodOrder(foodOrder) : null,
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch booking" });
  }
};



export const getAllMovieBookings = async (req, res) => {
  try {
    const parsedPage = Number.parseInt(String(req.query.page ?? "1"), 10);
    const parsedLimit = Number.parseInt(String(req.query.limit ?? "0"), 10);

    const page = Number.isNaN(parsedPage) || parsedPage < 1 ? 1 : parsedPage;
    const limit = Number.isNaN(parsedLimit) || parsedLimit < 1
      ? 0
      : Math.min(parsedLimit, 50);
    const usePagination = limit > 0;
    const skip = usePagination ? (page - 1) * limit : 0;
    const reviewableStatuses = ["paid", "expired", "booked", "BOOKED"];

    const basePipeline = [
      { $match: { userId: req.user.id } },
      { $match: { showType: "movie" } },
      {
        $addFields: {
          bookingStatusRaw: "$status",
          itemId: { $toObjectId: "$itemId" },
        },
      },

      {
        $lookup: {
          from: "movies",
          localField: "itemId",
          foreignField: "_id",
          as: "show",
          pipeline: [{ $project: { name: 1, imageUrl: 1 } }],
        },
      },
      { $unwind: { path: "$show", preserveNullAndEmptyArrays: true } },

      {
        $lookup: {
          from: "payments",
          localField: "_id",
          foreignField: "bookingId",
          as: "payment",
          // One row per booking: "success" sorts ahead of "refunded".
          pipeline: [
            { $sort: { status: -1 } },
            { $limit: 1 },
            { $project: { status: 1, method: 1, amount: 1 } },
          ],
        },
      },
      { $unwind: { path: "$payment", preserveNullAndEmptyArrays: true } },

      // Food order (status and lines) for the booking card.
      {
        $lookup: {
          from: "food_orders",
          localField: "_id",
          foreignField: "bookingId",
          as: "foodOrder",
          pipeline: [{ $project: { orderNo: 1, status: 1, totalAmount: 1, items: 1 } }],
        },
      },
      { $unwind: { path: "$foodOrder", preserveNullAndEmptyArrays: true } },

      // ⭐ Extract hour & minute
      {
        $addFields: {
          hour: { $toInt: { $substr: ["$slot", 0, 2] } },
          minute: { $substr: ["$slot", 3, 2] },
          period: { $substr: ["$slot", 6, 2] },
        },
      },

      // ⭐ Convert to 24-hour
      {
        $addFields: {
          hour24: {
            $cond: [
              { $eq: ["$period", "PM"] },
              {
                $cond: [
                  { $eq: ["$hour", 12] },
                  12,
                  { $add: ["$hour", 12] },
                ],
              },
              {
                $cond: [
                  { $eq: ["$hour", 12] },
                  0,
                  "$hour",
                ],
              },
            ],
          },
        },
      },

      // ⭐ Build datetime string
      {
        $addFields: {
          showDateTime: {
            $dateFromString: {
              dateString: {
                $concat: [
                  "$date",
                  "T",
                  {
                    $cond: [
                      { $lt: ["$hour24", 10] },
                      { $concat: ["0", { $toString: "$hour24" }] },
                      { $toString: "$hour24" },
                    ],
                  },
                  ":",
                  "$minute",
                  ":00",
                ],
              },
              timezone: "Asia/Kolkata",
            },
          },
        },
      },

      {
        $lookup: {
          from: "reviews",
          let: { bookingId: { $toString: "$_id" } },
          pipeline: [
            {
              $match: {
                $expr: {
                  $eq: ["$booking_id", "$$bookingId"],
                },
              },
            },
            {
              $project: {
                _id: 1,
                rating: 1,
                created_at: 1,
              },
            },
          ],
          as: "reviewDocs",
        },
      },

      // ⭐ Expire logic + review actions
      {
        $addFields: {
          showTime: "$showDateTime",
          showTimePassed: { $lt: ["$showDateTime", "$$NOW"] },
          reviewSubmitted: {
            $gt: [{ $size: "$reviewDocs" }, 0],
          },
          reviewId: {
            $ifNull: [{ $arrayElemAt: ["$reviewDocs._id", 0] }, null],
          },
          canReview: {
            $and: [
              { $lt: ["$showDateTime", "$$NOW"] },
              { $in: ["$bookingStatusRaw", reviewableStatuses] },
              { $eq: [{ $size: "$reviewDocs" }, 0] },
            ],
          },
          status: {
            $cond: [
              {
                $and: [
                  { $lt: ["$showDateTime", "$$NOW"] },
                  { $in: ["$bookingStatusRaw", ["pending", "paid"]] },
                ],
              },
              "expired",
              "$status",
            ],
          },
        },
      },

      {
        $project: {
          hour: 0,
          minute: 0,
          period: 0,
          hour24: 0,
          showDateTime: 0,
          reviewDocs: 0,
          bookingStatusRaw: 0,
        },
      },
    ];

    let bookings = [];
    let totalCount = 0;

    if (usePagination) {
      const [{ data = [], meta = [] } = {}] = await Booking.aggregate([
        ...basePipeline,
        { $sort: { createdAt: -1 } },
        {
          $facet: {
            data: [{ $skip: skip }, { $limit: limit }],
            meta: [{ $count: "total" }],
          },
        },
      ]);

      bookings = data;
      totalCount = meta[0]?.total ?? 0;
    } else {
      bookings = await Booking.aggregate([
        ...basePipeline,
        { $sort: { createdAt: -1 } },
      ]);
      totalCount = bookings.length;
    }

    res.status(200).json({
      success: true,
      count: bookings.length,
      totalCount,
      data: bookings,
      pagination: {
        page,
        limit: usePagination ? limit : totalCount,
        total: totalCount,
        hasMore: usePagination ? skip + bookings.length < totalCount : false,
      },
    })
  } catch (error) {
    console.error("Error fetching bookings:", error)

    res.status(500).json({
      success: false,
      message: "Failed to fetch bookings",
    })
  }
}

// Takes back the points this booking earned, as far as the balance allows.
const reverseEarnedRewardPoints = async ({ booking, session }) => {
  const earned = await RewardTransaction.find({
    bookingId: booking._id,
    user: booking.userId,
    type: "earn",
  })
    .select("points")
    .session(session);
  const earnedPoints = earned.reduce((total, item) => total + item.points, 0);

  if (earnedPoints <= 0) return 0;

  const user = await User.findById(booking.userId).select("rewardPoints").session(session);
  const balanceBefore = Number((user?.rewardPoints ?? 0).toFixed(2));
  const points = Number(Math.min(earnedPoints, balanceBefore).toFixed(2));

  if (points <= 0) return 0;

  const balanceAfter = Number((balanceBefore - points).toFixed(2));
  await User.updateOne(
    { _id: booking.userId },
    { $set: { rewardPoints: balanceAfter } },
    { session }
  );

  // RewardTransaction points start at 1.
  if (points >= 1) {
    await RewardTransaction.create(
      [
        {
          user: booking.userId,
          type: "reversal",
          points,
          balanceBefore,
          balanceAfter,
          bookingId: booking._id,
        },
      ],
      { session }
    );
  }

  return points;
};

// Cancels a paid movie, event or gaming booking. The refund goes to the wallet.
export const cancelBooking = async (req, res) => {
  let session;

  try {
    const userId = toIdString(req.user?.id);
    const bookingId = req.params.id;

    if (!userId || !mongoose.isValidObjectId(bookingId)) {
      throw createHttpError("Booking not found", 404);
    }

    session = await mongoose.startSession();
    let outcome;
    let cancelledFoodOrder = null;

    await session.withTransaction(async () => {
      const booking = await Booking.findOne({ _id: bookingId, userId }).session(session);

      if (!booking) {
        throw createHttpError("Booking not found", 404);
      }

      if (booking.status === "cancelled") {
        throw createHttpError("Booking already cancelled", 400);
      }

      if (booking.status === "expired") {
        throw createHttpError("Cannot cancel expired booking", 400);
      }

      if (booking.status !== "paid") {
        throw createHttpError("Only a paid booking can be cancelled", 400);
      }

      const showStartsAt = getShowStartTime(booking.date, booking.slot);

      if (!showStartsAt || showStartsAt <= new Date()) {
        throw createHttpError("Cannot cancel a show that has already started", 400);
      }

      // One person already inside is enough: the booking is refunded as a whole or not at all.
      if (await CheckIn.exists({ bookingId: booking._id }).session(session)) {
        throw createHttpError("This ticket has already been scanned at the entry, so it cannot be cancelled.", 400);
      }

      const payment = await Payment.findOne({
        bookingId: booking._id,
        status: "success",
      }).session(session);

      if (!payment) {
        throw createHttpError("Payment not found", 404);
      }

      // A pending food order is cancelled and its stock returned; food that is already
      // prepared blocks the cancellation unless the admin setting allows refunding it.
      // The food amount is part of the payment, so it is refunded with the tickets below.
      cancelledFoodOrder = await cancelFoodOrderForBooking({ booking, session });

      booking.status = "cancelled";
      await booking.save({ session });

      const releasedSeats = await BookedSeat.find({ bookingId: booking._id })
        .select("showId seatId")
        .session(session)
        .lean();
      await BookedSeat.deleteMany({ bookingId: booking._id }, { session });

      // Queued for the admin, who approves it and credits the wallet.
      payment.status = "refund_initiated";
      await payment.save({ session });

      const reversedRewardPoints = await reverseEarnedRewardPoints({ booking, session });

      outcome = {
        booking,
        releasedSeats,
        refundAmount: payment.amount,
        reversedRewardPoints,
      };
    });

    const { booking, releasedSeats, ...refund } = outcome;
    announceFoodCancelled(cancelledFoodOrder);

    emitAppEvent("booking:cancelled", {
      userId,
      bookingId: String(booking._id),
      category: ["event", "gaming"].includes(booking.showType) ? booking.showType : "movie",
    });

    if (releasedSeats.length > 0) {
      try {
        await emitSeatUnlocked({
          showId: releasedSeats[0].showId,
          seatIds: releasedSeats.map((seat) => seat.seatId),
          userId,
          reason: "cancelled",
        });
      } catch (realtimeError) {
        console.error("Post-cancellation seat update failed:", realtimeError);
      }
    }

    return res.status(200).json({
      success: true,
      message: "Booking cancelled. The refund will be added to your wallet once approved.",
      data: booking,
      ...refund,
    });
  } catch (error) {
    console.error("Cancel booking error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Failed to cancel booking",
    });
  } finally {
    await session?.endSession();
  }
};


export const getUserBookingStats = async (req, res) => {
  try {
    const userId = req.user.id;
    const now = new Date();

    const totalBookings = await Booking.countDocuments({ userId:userId });

    const paidBookings = await Booking.find({
      userId: userId,
      status: "paid",
    });

    const upcomingPaidBookings = paidBookings.filter((b) => {
      const showDateTime = getShowStartTime(b.date, b.slot);
      return showDateTime > now;
    }).length;

    res.json({
      stats: {
        totalBookings,
        upcomingPaidBookings,
      },
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch booking stats" });
  }
};

// to get latest 4 bookings
export const getLatestBookings = async (req, res) => {
  try {
    const userId = req.user.id;
    
    const bookings = await Booking.find({
      userId: userId,
      status: "paid",
    })
      .sort({ createdAt: -1 })
      .limit(4)
      .lean();

    const modelMap = {
      movie: Movie,
      event: Event,
      gaming: Gaming,
    };

    const results = await Promise.all(
      bookings.map(async (booking) => {
        const Model = modelMap[booking.showType];
        let item = Model
          ? await Model.findById(booking.itemId).lean()
          : null;

        // Events and gaming listings are titled "title"; give them the same "name" the movie cards read.
        if (item && booking.showType !== "movie") {
          item = { ...item, name: item.title || item.name, venueLabel: [item.venue, item.city].filter(Boolean).join(", ") };
        }

        return { booking, item };
      })
    );

    res.json({ bookings: results });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch latest bookings" });
  }
};

// export const getAllEventBookings = async (req, res) => {
//   try {
//     const bookings = await Booking.find({ type: "movie" }).sort({
//       createdAt: -1,
//     });

//     res.status(200).json({
//       success: true,
//       data: bookings,
//     });
//   } catch (error) {
//     res.status(500).json({
//       success: false,
//       message: "Failed to fetch bookings",
//       error: error.message,
//     });
//   }
// };

// export const getAllSportsBookings = async (req, res) => {
//   try {
//     const bookings = await Booking.find({ type: "movie" }).sort({
//       createdAt: -1,
//     });

//     res.status(200).json({
//       success: true,
//       data: bookings,
//     });
//   } catch (error) {
//     res.status(500).json({
//       success: false,
//       message: "Failed to fetch bookings",
//       error: error.message,
//     });
//   }
// };
