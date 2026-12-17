import mongoose from "mongoose";
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import SportBooking from "../../sports/models/Booking.js";
import TrainBooking from "../../trains/models/TrainBooking.js";
import Train from "../../trains/models/Train.js";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import User from "../../user/model/User.js";
import { WalletTransaction } from "../../wallet/model/WalletTransaction.js";
import Notification from "../../notifications/model/Notification.js";
import { emitUserNotification } from "../../chat/socket/chat.socket.js";
import { emitAppEvent } from "../../../utils/appEvents.js";

const TYPE_CONFIG = {
  movies: {
    label: "Movies",
    match: { showType: "movie" },
    lookup: {
      from: "movies",
      localField: "itemObjectId",
      foreignField: "_id",
      as: "showDoc",
      pipeline: [{ $project: { name: 1, imageUrl: 1 } }],
    },
    title: { $ifNull: ["$showDoc.name", "Movie"] },
    theater: "$cinemaId",
    collection: Booking,
  },
  events: {
    label: "Events",
    match: { showType: "event" },
    lookup: {
      from: "events",
      localField: "itemObjectId",
      foreignField: "_id",
      as: "showDoc",
      pipeline: [{ $project: { title: 1, venue: 1, city: 1, imageUrl: 1 } }],
    },
    title: { $ifNull: ["$showDoc.title", "Event"] },
    theater: {
      $ifNull: [
        {
          $cond: [
            { $and: ["$showDoc.venue", "$showDoc.city"] },
            { $concat: ["$showDoc.venue", ", ", "$showDoc.city"] },
            "$showDoc.venue",
          ],
        },
        "$cinemaId",
      ],
    },
    collection: Booking,
  },
  gaming: {
    label: "Gaming",
    match: { showType: "gaming" },
    lookup: {
      from: "gamings",
      localField: "itemObjectId",
      foreignField: "_id",
      as: "showDoc",
      pipeline: [{ $project: { title: 1, venue: 1, city: 1, imageUrl: 1 } }],
    },
    title: { $ifNull: ["$showDoc.title", "Gaming"] },
    theater: {
      $ifNull: [
        {
          $cond: [
            { $and: ["$showDoc.venue", "$showDoc.city"] },
            { $concat: ["$showDoc.venue", ", ", "$showDoc.city"] },
            "$showDoc.venue",
          ],
        },
        "$cinemaId",
      ],
    },
    collection: Booking,
  },
};

const STATUS_OPTIONS = ["pending", "paid", "failed", "cancelled", "expired"];
const PAYMENT_STATUS_OPTIONS = ["paid", "failed", "refunded", "refund_initiated"];
const PAYMENT_METHOD_OPTIONS = ["upi", "card", "wallet", "netbanking"];
const BOOKING_TYPE_OPTIONS = ["movie", "event", "gaming", "sports", "train"];
const TIME_RANGES = new Set(["today", "7d", "30d", "90d"]);
/** A payment can only be refunded if money was actually taken and not yet returned. */
const REFUNDABLE_STATUSES = ["success", "refund_initiated"];

function requireAdmin(req, res) {
  if (req.user?.role !== "admin") {
    res.status(403).json({ success: false, message: "Admin access required" });
    return false;
  }
  return true;
}

function getDateRange(range) {
  if (!TIME_RANGES.has(range)) return null;

  const now = new Date();
  const start = new Date(now);

  if (range === "today") {
    start.setHours(0, 0, 0, 0);
  } else if (range === "7d") {
    start.setDate(now.getDate() - 7);
  } else if (range === "30d") {
    start.setDate(now.getDate() - 30);
  } else if (range === "90d") {
    start.setDate(now.getDate() - 90);
  }

  return { $gte: start, $lte: now };
}

function money(value) {
  return Number(value || 0);
}

function percent(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 100);
}

function baseBookingPipeline(config) {
  return [
    { $match: config.match },
    {
      $addFields: {
        itemObjectId: {
          $convert: {
            input: "$itemId",
            to: "objectId",
            onError: null,
            onNull: null,
          },
        },
        userObjectId: {
          $convert: {
            input: "$userId",
            to: "objectId",
            onError: null,
            onNull: null,
          },
        },
      },
    },
    { $lookup: config.lookup },
    { $unwind: { path: "$showDoc", preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: "users",
        localField: "userObjectId",
        foreignField: "_id",
        as: "userDoc",
        pipeline: [{ $project: { name: 1, email: 1 } }],
      },
    },
    { $unwind: { path: "$userDoc", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        title: config.title,
        userName: { $ifNull: ["$userDoc.name", "$userDoc.email", "Guest User"] },
        userEmail: { $ifNull: ["$userDoc.email", "No email"] },
        theater: { $ifNull: [config.theater, "Venue TBD"] },
        ticketCount: { $size: { $ifNull: ["$seatIds", []] } },
        saleAmount: {
          $cond: [
            { $not: [{ $in: ["$status", ["failed", "cancelled", "expired"]] }] },
            { $ifNull: ["$amount", { $ifNull: ["$totalPrice", { $ifNull: ["$price", { $ifNull: ["$total", 0] }] }] }] },
            0,
          ],
        },
        bookingTime: "$createdAt",
      },
    },
  ];
}

function sportBasePipeline() {
  return [
    {
      $addFields: {
        userObjectId: {
          $convert: {
            input: "$userId",
            to: "objectId",
            onError: null,
            onNull: null,
          },
        },
      },
    },
    {
      $lookup: {
        from: "users",
        localField: "userObjectId",
        foreignField: "_id",
        as: "userDoc",
        pipeline: [{ $project: { name: 1, email: 1 } }],
      },
    },
    { $unwind: { path: "$userDoc", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        title: {
          $ifNull: [
            "$teams.label",
            {
              $concat: [
                { $ifNull: ["$teams.teamA", "Team A"] },
                " vs ",
                { $ifNull: ["$teams.teamB", "Team B"] },
              ],
            },
          ],
        },
        userName: { $ifNull: ["$userDoc.name", "$userDoc.email", "Guest User"] },
        userEmail: { $ifNull: ["$userDoc.email", "No email"] },
        theater: {
          $ifNull: [
            {
              $cond: [
                { $and: ["$venue.name", "$venue.city"] },
                { $concat: ["$venue.name", ", ", "$venue.city"] },
                "$venue.name",
              ],
            },
            "Stadium TBD",
          ],
        },
        saleAmount: {
          $cond: [
            { $not: [{ $in: ["$status", ["failed", "cancelled", "expired"]] }] },
            { $ifNull: ["$amount", { $ifNull: ["$totalPrice", { $ifNull: ["$price", { $ifNull: ["$total", 0] }] }] }] },
            0,
          ],
        },
        bookingTime: "$createdAt",
        showType: { $ifNull: ["$sportType", "sports"] },
      },
    },
  ];
}

function trainBasePipeline() {
  return [
    {
      $lookup: {
        from: "trains",
        localField: "trainId",
        foreignField: "_id",
        as: "trainDoc",
        pipeline: [{ $project: { trainName: 1, trainNumber: 1, fromStation: 1, toStation: 1, departureTime: 1, arrivalTime: 1 } }],
      },
    },
    { $unwind: { path: "$trainDoc", preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: "users",
        localField: "userId",
        foreignField: "_id",
        as: "userDoc",
        pipeline: [{ $project: { name: 1, email: 1 } }],
      },
    },
    { $unwind: { path: "$userDoc", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        status: {
          $cond: [{ $eq: ["$status", "confirmed"] }, "paid", "$status"],
        },
        title: {
          $concat: [
            { $ifNull: ["$trainDoc.trainName", "Train booking"] },
            {
              $cond: [
                "$trainDoc.trainNumber",
                { $concat: [" #", "$trainDoc.trainNumber"] },
                "",
              ],
            },
          ],
        },
        userName: { $ifNull: ["$userDoc.name", "$userDoc.email", "Guest User"] },
        userEmail: { $ifNull: ["$userDoc.email", "No email"] },
        theater: {
          $concat: [
            { $ifNull: ["$trainDoc.fromStation", "From"] },
            " to ",
            { $ifNull: ["$trainDoc.toStation", "To"] },
          ],
        },
        ticketCount: { $size: { $ifNull: ["$seats", []] } },
        saleAmount: {
          $cond: [
            { $not: [{ $in: ["$status", ["failed", "cancelled", "expired"]] }] },
            { $ifNull: ["$totalPrice", { $ifNull: ["$amount", 0] }] },
            0,
          ],
        },
        bookingTime: "$createdAt",
        showType: "train",
        date: "$journeyDate",
        slot: "$trainDoc.departureTime",
        seatIds: { $ifNull: ["$seats", []] },
        amount: "$totalPrice",
        paymentId: "$payment.transactionId",
        razorpayOrderId: { $ifNull: ["$payment.orderId", "$razorpayOrderId"] },
      },
    },
  ];
}

function ordersBasePipeline() {
  return [
    {
      $lookup: {
        from: "bookings",
        localField: "bookingId",
        foreignField: "_id",
        as: "movieBooking",
      },
    },
    {
      $lookup: {
        from: "sportbookings",
        localField: "bookingId",
        foreignField: "_id",
        as: "sportBooking",
      },
    },
    {
      $lookup: {
        from: "trainbookings",
        localField: "bookingId",
        foreignField: "_id",
        as: "trainBooking",
      },
    },
    {
      $addFields: {
        movieBooking: { $arrayElemAt: ["$movieBooking", 0] },
        sportBooking: { $arrayElemAt: ["$sportBooking", 0] },
        trainBooking: { $arrayElemAt: ["$trainBooking", 0] },
      },
    },
    {
      $addFields: {
        booking: { $ifNull: ["$movieBooking", { $ifNull: ["$sportBooking", "$trainBooking"] }] },
      },
    },
    {
      $lookup: {
        from: "trains",
        localField: "trainBooking.trainId",
        foreignField: "_id",
        as: "trainDoc",
        pipeline: [{ $project: { trainName: 1, trainNumber: 1, fromStation: 1, toStation: 1, departureTime: 1 } }],
      },
    },
    { $unwind: { path: "$trainDoc", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        movieItemIdObj: {
          $convert: {
            input: "$movieBooking.itemId",
            to: "objectId",
            onError: null,
            onNull: null,
          },
        },
      },
    },
    {
      $lookup: {
        from: "movies",
        localField: "movieItemIdObj",
        foreignField: "_id",
        as: "movieDoc",
        pipeline: [{ $project: { name: 1, title: 1 } }],
      },
    },
    { $unwind: { path: "$movieDoc", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        userObjectId: {
          $convert: {
            input: "$booking.userId",
            to: "objectId",
            onError: null,
            onNull: null,
          },
        },
      },
    },
    {
      $lookup: {
        from: "users",
        localField: "userObjectId",
        foreignField: "_id",
        as: "userDoc",
        pipeline: [{ $project: { name: 1, email: 1 } }],
      },
    },
    { $unwind: { path: "$userDoc", preserveNullAndEmptyArrays: true } },
    {
      $addFields: {
        paymentStatus: {
          $cond: [
            { $and: [{ $eq: ["$booking.status", "cancelled"] }, { $in: ["$status", REFUNDABLE_STATUSES] }] },
            "refund_initiated",
            {
              $cond: [
                { $eq: ["$status", "success"] },
                "paid",
                {
                  $cond: [
                    { $eq: ["$status", "refund_initiated"] },
                    "refund_initiated",
                    {
                      $cond: [
                        { $in: ["$status", ["refunded"]] },
                        "refunded",
                        {
                          $cond: [
                            { $eq: ["$booking.status", "refunded"] },
                            "refunded",
                            "failed",
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            }
          ],
        },
        userName: { $ifNull: ["$userDoc.name", "Guest User"] },
        userEmail: { $ifNull: ["$userDoc.email", "No email"] },
        bookingStatus: {
          $cond: [
            { $and: [{ $ifNull: ["$trainBooking._id", false] }, { $eq: ["$booking.status", "confirmed"] }] },
            "paid",
            { $ifNull: ["$booking.status", "unknown"] },
          ],
        },
        ticketCount: { $size: { $ifNull: ["$booking.seatIds", { $ifNull: ["$booking.seats", []] }] } },
        // A cancelled train is refunded at the stored (75%) amount, so show that.
        totalAmount: {
          $cond: [
            {
              $and: [
                { $eq: ["$trainBooking.status", "cancelled"] },
                { $ne: ["$status", "failed"] },
                { $gt: ["$trainBooking.cancellationDetails.refundAmount", null] },
              ],
            },
            "$trainBooking.cancellationDetails.refundAmount",
            { $ifNull: ["$amount", { $ifNull: ["$booking.amount", { $ifNull: ["$booking.totalPrice", 0] }] }] },
          ],
        },
        paymentMethod: { $ifNull: ["$method", "wallet"] },
        createdDate: "$createdAt",
        settledDate: "$updatedAt",
        bookingType: {
          $cond: [
            { $ifNull: ["$trainBooking._id", false] },
            "train",
            {
              $cond: [
                { $ifNull: ["$sportBooking._id", false] },
                "sports",
                { $ifNull: ["$booking.showType", "movies"] },
              ],
            },
          ],
        },
        bookingTitle: {
          $cond: [
            { $ifNull: ["$trainBooking._id", false] },
            {
              $ifNull: [
                "$title",
                {
                  $concat: [
                    { $ifNull: ["$trainDoc.trainName", "Train booking"] },
                    {
                      $cond: [
                        "$trainDoc.trainNumber",
                        { $concat: [" #", "$trainDoc.trainNumber"] },
                        "",
                      ],
                    },
                  ],
                },
              ],
            },
            {
              $cond: [
                { $ifNull: ["$sportBooking._id", false] },
                {
                  $ifNull: [
                    "$booking.teams.label",
                    {
                      $concat: [
                        { $ifNull: ["$booking.teams.teamA", "Team A"] },
                        " vs ",
                        { $ifNull: ["$booking.teams.teamB", "Team B"] },
                      ],
                    },
                  ],
                },
                {
                  $ifNull: [
                    "$title",
                    {
                      $ifNull: [
                        "$movieDoc.name",
                        {
                          $ifNull: [
                            "$movieDoc.title",
                            { $ifNull: ["$booking.movieName", "Movie booking"] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        bookingVenue: {
          $cond: [
            { $ifNull: ["$trainBooking._id", false] },
            {
              $ifNull: [
                "$details",
                {
                  $concat: [
                    { $ifNull: ["$trainDoc.fromStation", "From"] },
                    " to ",
                    { $ifNull: ["$trainDoc.toStation", "To"] },
                  ],
                },
              ],
            },
            {
              $cond: [
                { $ifNull: ["$sportBooking._id", false] },
                {
                  $ifNull: [
                    {
                      $cond: [
                        { $and: ["$booking.venue.name", "$booking.venue.city"] },
                        { $concat: ["$booking.venue.name", ", ", "$booking.venue.city"] },
                        "$booking.venue.name",
                      ],
                    },
                    "Stadium TBD",
                  ],
                },
                { $ifNull: ["$booking.cinemaId", "Venue TBD"] },
              ],
            },
          ],
        },
        bookingDate: { $ifNull: ["$booking.date", { $ifNull: ["$booking.schedule.date", "$booking.journeyDate"] }] },
        bookingSlot: { $ifNull: ["$booking.slot", { $ifNull: ["$booking.schedule.time", "$trainDoc.departureTime"] }] },
        seatIds: { $ifNull: ["$booking.seatIds", { $ifNull: ["$booking.seats", []] }] },
        coupon: "$booking.coupon",
        couponDiscount: { $ifNull: ["$booking.couponDiscount", 0] },
        rewardPointsRedeemed: { $ifNull: ["$booking.rewardPointsRedeemed", 0] },
        rewardDiscount: { $ifNull: ["$booking.rewardDiscount", 0] },
        refundId: "$refundId",
        currency: { $ifNull: ["$currency", "INR"] },
      },
    },
  ];
}

async function syncCancelledTrainRefundPayments() {
  const cancelledTrainBookings = await TrainBooking.find({
    status: "cancelled",
    "payment.transactionId": { $nin: [null, ""] },
    "payment.status": "success",
  })
    .populate("trainId", "trainName trainNumber fromStation toStation")
    .limit(100);

  const refundedIds = await Payment.find({
    bookingId: { $in: cancelledTrainBookings.map((booking) => booking._id) },
    status: "refunded",
  }).distinct("bookingId");
  const refunded = new Set(refundedIds.map(String));

  await Promise.all(cancelledTrainBookings.map(async (booking) => {
    if (refunded.has(String(booking._id))) return;

    const train = booking.trainId || {};
    const title = train?.trainName
      ? `${train.trainName}${train.trainNumber ? ` #${train.trainNumber}` : ""}`
      : "Train booking";
    const details = train?.fromStation && train?.toStation
      ? `${train.fromStation} to ${train.toStation}`
      : "Train journey";

    // The status filter stops a refund that completed a moment ago from being
    // reopened; the upsert then hits the unique paymentId and is ignored.
    await Payment.findOneAndUpdate(
      {
        bookingId: booking._id,
        paymentId: booking.payment.transactionId,
        status: { $ne: "refunded" },
      },
      {
        $set: {
          bookingType: "train",
          showType: "train",
          title,
          details,
          bookingId: booking._id,
          orderId: booking.payment.orderId || booking.razorpayOrderId || `train_order_${booking._id}`,
          paymentId: booking.payment.transactionId,
          signature: booking.payment.signature || "train",
          method: booking.payment.method || "upi",
          amount: booking.payment.amount || booking.totalPrice,
          currency: booking.payment.currency || "INR",
          status: "refund_initiated",
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).catch((error) => {
      if (error.code !== 11000) throw error;
    });
  }));
}

/**
 * Order outcome counts for one booking collection.
 *
 * An "order" is a booking, not a payment document: a booking with no payment row
 * yet is still an order (it lands in `pendingOrders`), which is why the old
 * Payment-based count came out lower than totalBookings.
 *
 * Every booking lands in exactly ONE bucket, by this precedence:
 *   refunded > cancelled > failed > paid > pending
 * so the buckets always sum to totalOrders. The old query tested the payment
 * status and the booking status independently, so a paid-then-cancelled booking
 * was counted twice (once as paid, once as cancelled).
 */
async function orderOutcomeStats(collection, matchFilter = {}, dateMatch = {}) {
  const filter = { ...matchFilter, ...dateMatch };
  const matchStage = Object.keys(filter).length > 0 ? [{ $match: filter }] : [];

  const [stats = {}] = await collection.aggregate([
    ...matchStage,
    {
      $lookup: {
        from: "payments",
        let: { bookingId: "$_id" },
        pipeline: [
          { $match: { $expr: { $eq: ["$bookingId", "$$bookingId"] } } },
          { $project: { _id: 0, status: 1 } },
        ],
        as: "paymentDocs",
      },
    },
    { $addFields: { payStatuses: { $ifNull: ["$paymentDocs.status", []] } } },
    {
      $addFields: {
        outcome: {
          $switch: {
            branches: [
              {
                case: {
                  $or: [
                    { $in: ["refunded", "$payStatuses"] },
                    { $in: ["refund_initiated", "$payStatuses"] },
                    { $eq: ["$status", "refunded"] },
                  ],
                },
                then: "refunded",
              },
              { case: { $eq: ["$status", "cancelled"] }, then: "cancelled" },
              {
                case: {
                  $or: [
                    { $in: ["$status", ["failed", "expired"]] },
                    { $in: ["failed", "$payStatuses"] },
                  ],
                },
                then: "failed",
              },
              {
                case: {
                  $or: [
                    { $in: ["$status", ["paid", "confirmed"]] },
                    { $in: ["success", "$payStatuses"] },
                  ],
                },
                then: "paid",
              },
            ],
            default: "pending",
          },
        },
      },
    },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        paidOrders: { $sum: { $cond: [{ $eq: ["$outcome", "paid"] }, 1, 0] } },
        failedOrders: { $sum: { $cond: [{ $eq: ["$outcome", "failed"] }, 1, 0] } },
        refundedOrders: { $sum: { $cond: [{ $eq: ["$outcome", "refunded"] }, 1, 0] } },
        cancelledOrders: { $sum: { $cond: [{ $eq: ["$outcome", "cancelled"] }, 1, 0] } },
        pendingOrders: { $sum: { $cond: [{ $eq: ["$outcome", "pending"] }, 1, 0] } },
      },
    },
  ]);

  return {
    totalOrders: stats.totalOrders || 0,
    paidOrders: stats.paidOrders || 0,
    failedOrders: stats.failedOrders || 0,
    refundedOrders: stats.refundedOrders || 0,
    cancelledOrders: stats.cancelledOrders || 0,
    pendingOrders: stats.pendingOrders || 0,
  };
}

async function typeStats(type, dateMatch = {}) {
  const pipeline = type === "sports"
    ? sportBasePipeline()
    : type === "trains"
      ? trainBasePipeline()
      : baseBookingPipeline(TYPE_CONFIG[type]);
  const collection = type === "sports" ? SportBooking : type === "trains" ? TrainBooking : TYPE_CONFIG[type].collection;
  const matchStage = Object.keys(dateMatch).length > 0 ? [{ $match: dateMatch }] : [];
  const [stats = {}] = await collection.aggregate([
    ...matchStage,
    ...pipeline,
    {
      $group: {
        _id: null,
        totalBookings: { $sum: 1 },
        totalTickets: { $sum: "$ticketCount" },
        totalSales: { $sum: "$saleAmount" },
        pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
        refunds: { $sum: { $cond: [{ $in: ["$status", ["cancelled", "refunded"]] }, 1, 0] } },
      },
    },
  ]);

  return {
    totalBookings: stats.totalBookings || 0,
    totalTickets: stats.totalTickets || 0,
    totalSales: money(stats.totalSales),
    pending: stats.pending || 0,
    refunds: stats.refunds || 0,
    averageOrderValue: stats.totalBookings ? Math.round(money(stats.totalSales) / stats.totalBookings) : 0,
  };
}

const ANALYTICS_LIMIT = 20000;

// One compact row per booking for the dashboard charts. No customer details.
export async function loadBookingFacts(dateMatch = {}) {
  const matchStage = Object.keys(dateMatch).length > 0 ? [{ $match: dateMatch }] : [];
  const perType = await Promise.all(
    ["movies", "sports", "events", "gaming"].map(async (type) => { // trains are hidden from the dashboard
      const pipeline = type === "sports"
        ? sportBasePipeline()
        : type === "trains"
          ? trainBasePipeline()
          : [{ $match: TYPE_CONFIG[type].match }, ...baseBookingPipeline(TYPE_CONFIG[type])];
      const collection = type === "sports" ? SportBooking : type === "trains" ? TrainBooking : TYPE_CONFIG[type].collection;
      const rows = await collection.aggregate([
        ...matchStage,
        { $sort: { createdAt: -1 } },
        { $limit: ANALYTICS_LIMIT },
        ...pipeline,
        { $project: { title: 1, theater: 1, status: 1, saleAmount: 1, ticketCount: 1, createdAt: 1 } },
      ]);
      return rows.map((row) => ({ ...row, category: type }));
    })
  );
  const rows = perType.flat();

  const payments = await Payment.find({ bookingId: { $in: rows.map((row) => row._id) } })
    .select("bookingId method")
    .lean();
  const methods = new Map(payments.map((item) => [String(item.bookingId), item.method]));

  return rows.map((row) => ({
    category: row.category,
    status: row.status || "pending",
    venue: row.theater || "Venue TBD",
    title: row.title || "Untitled",
    method: methods.get(String(row._id)) || "",
    amount: money(row.saleAmount),
    tickets: row.ticketCount || 0,
    createdAt: row.createdAt || null,
  }));
}

export const getAdminAnalytics = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const start = new Date(String(req.query.startDate || ""));
    const end = new Date(String(req.query.endDate || ""));
    const dateMatch = Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())
      ? {}
      : { createdAt: { $gte: start, $lte: end } };

    res.json({ success: true, data: await loadBookingFacts(dateMatch) });
  } catch (error) {
    console.error("Admin analytics error:", error);
    res.status(500).json({ success: false, message: "Failed to load analytics" });
  }
};

export const getAdminDashboard = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const { startDate, endDate } = req.query;
    const dateMatch = {};
    if (startDate && endDate) {
      const startD = new Date(startDate);
      const endD = new Date(endDate);
      if (!isNaN(startD.getTime()) && !isNaN(endD.getTime())) {
        dateMatch.createdAt = { $gte: startD, $lte: endD };
      }
    }

    const paymentMatchStage = Object.keys(dateMatch).length > 0 ? [{ $match: dateMatch }] : [];

    const [
      movieStats,
      eventStats,
      gamingStats,
      sportStats,
      activeEvents,
      activeGaming,
      movieVenues,
      sportVenues,
      totalUsers,
      bookingOrderStats,
      sportOrderStats,
    ] = await Promise.all([
      typeStats("movies", dateMatch),
      typeStats("events", dateMatch),
      typeStats("gaming", dateMatch),
      typeStats("sports", dateMatch),
      Event.countDocuments({ endDateTime: { $gte: new Date() } }),
      Gaming.countDocuments({ endDateTime: { $gte: new Date() } }),
      Booking.distinct("cinemaId", { showType: "movie", cinemaId: { $nin: [null, ""] } }),
      SportBooking.distinct("venue.id", { "venue.id": { $nin: [null, ""] } }),
      User.aggregate([
        ...paymentMatchStage,
        {
          $group: {
            _id: null,
            totalUsers: { $sum: 1 },
            proUsers: { $sum: { $cond: [{ $eq: ["$membership", "pro"] }, 1, 0] } },
            freeUsers: { $sum: { $cond: [{ $ne: ["$membership", "pro"] }, 1, 0] } },
          },
        },
      ]),
      orderOutcomeStats(Booking, { showType: { $in: ["movie", "event", "gaming"] } }, dateMatch),
      orderOutcomeStats(SportBooking, {}, dateMatch),
    ]);

    const categories = [
      { type: "movies", label: "Movies", ...movieStats },
      { type: "sports", label: "Sports", ...sportStats },
      { type: "events", label: "Events", ...eventStats },
      { type: "gaming", label: "Gaming", ...gamingStats },
    ];

    const totalBookings = categories.reduce((sum, item) => sum + item.totalBookings, 0);
    const revenue = categories.reduce((sum, item) => sum + item.totalSales, 0);
    const pendingRefunds = categories.reduce((sum, item) => sum + (item.refunds || 0), 0);
    const orderSources = [bookingOrderStats, sportOrderStats];
    const orders = orderSources.reduce(
      (acc, item) => ({
        totalOrders: acc.totalOrders + item.totalOrders,
        paidOrders: acc.paidOrders + item.paidOrders,
        failedOrders: acc.failedOrders + item.failedOrders,
        refundedOrders: acc.refundedOrders + item.refundedOrders,
        cancelledOrders: acc.cancelledOrders + item.cancelledOrders,
        pendingOrders: acc.pendingOrders + item.pendingOrders,
      }),
      {
        totalOrders: 0,
        paidOrders: 0,
        failedOrders: 0,
        refundedOrders: 0,
        cancelledOrders: 0,
        pendingOrders: 0,
      }
    );
    const usersObj = (totalUsers && totalUsers[0]) ? totalUsers[0] : { totalUsers: 0, freeUsers: 0, proUsers: 0 };

    const currentYear = new Date().getFullYear();
    const yearStart = new Date(currentYear, 0, 1);
    const nextYearStart = new Date(currentYear + 1, 0, 1);

    const getMonthlyCategory = async (collection, dateMatchField = "createdAt", extraMatch = {}) => {
      return collection.aggregate([
        {
          $match: {
            [dateMatchField]: { $gte: yearStart, $lt: nextYearStart },
            ...extraMatch,
          },
        },
        {
          $group: {
            _id: {
              $toInt: {
                $dateToString: {
                  date: `$${dateMatchField}`,
                  format: "%m",
                  timezone: "Asia/Kolkata",
                },
              },
            },
            sales: { $sum: { $ifNull: ["$saleAmount", { $ifNull: ["$totalPrice", 0] }] } },
            count: { $sum: 1 },
          },
        },
      ]);
    };

    const [monthlyPaymentAgg, movieM, sportM, gamingM, eventM] = await Promise.all([
      Payment.aggregate([
        {
          $match: {
            createdAt: { $gte: yearStart, $lt: nextYearStart },
            bookingType: { $nin: ["train", "trains"] },
            showType: { $nin: ["train", "trains"] },
          },
        },
        {
          $group: {
            _id: {
              $toInt: {
                $dateToString: {
                  date: "$createdAt",
                  format: "%m",
                  timezone: "Asia/Kolkata",
                },
              },
            },
            paidAmount: {
              $sum: { $cond: [{ $eq: ["$status", "success"] }, { $ifNull: ["$amount", 0] }, 0] },
            },
            failedAmount: {
              $sum: { $cond: [{ $eq: ["$status", "failed"] }, { $ifNull: ["$amount", 0] }, 0] },
            },
            refundedAmount: {
              $sum: { $cond: [{ $in: ["$status", ["refunded", "refund_initiated", "cancelled"]] }, { $ifNull: ["$amount", 0] }, 0] },
            },
            paidCount: {
              $sum: { $cond: [{ $eq: ["$status", "success"] }, 1, 0] },
            },
            failedCount: {
              $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] },
            },
            refundedCount: {
              $sum: { $cond: [{ $in: ["$status", ["refunded", "refund_initiated", "cancelled"]] }, 1, 0] },
            },
          },
        },
      ]),
      getMonthlyCategory(Booking, "createdAt", { showType: "movie", status: { $nin: ["cancelled", "failed", "expired"] } }),
      getMonthlyCategory(SportBooking, "createdAt", { status: { $nin: ["cancelled", "failed"] } }),
      getMonthlyCategory(Booking, "createdAt", { showType: "gaming", status: { $nin: ["cancelled", "failed"] } }),
      getMonthlyCategory(Booking, "createdAt", { showType: "event", status: { $nin: ["cancelled", "failed"] } }),
    ]);

    const monthlyRevenue = Array.from({ length: 12 }, (_, index) => {
      const month = index + 1;
      const p = monthlyPaymentAgg.find((item) => item._id === month) || {};
      const mM = movieM.find((item) => item._id === month) || {};
      const sM = sportM.find((item) => item._id === month) || {};
      const gM = gamingM.find((item) => item._id === month) || {};
      const eM = eventM.find((item) => item._id === month) || {};

      const catSales = (mM.sales || 0) + (sM.sales || 0) + (gM.sales || 0) + (eM.sales || 0);
      const catCount = (mM.count || 0) + (sM.count || 0) + (gM.count || 0) + (eM.count || 0);

      const paidRev = p.paidAmount || catSales;
      const paidCnt = p.paidCount || catCount;

      return {
        month: new Date(currentYear, index, 1).toLocaleString("en-IN", { month: "short" }),
        revenue: money(paidRev),
        paidCount: paidCnt,
        failedCount: p.failedCount || 0,
        refundedCount: p.refundedCount || 0,
        paidAmount: money(paidRev),
        failedAmount: money(p.failedAmount || 0),
        refundedAmount: money(p.refundedAmount || 0),
        byCategory: {
          movies: { sales: money(mM.sales || 0), count: mM.count || 0 },
          sports: { sales: money(sM.sales || 0), count: sM.count || 0 },
          gaming: { sales: money(gM.sales || 0), count: gM.count || 0 },
          events: { sales: money(eM.sales || 0), count: eM.count || 0 },
        },
      };
    });

    res.json({
      success: true,
      data: {
        kpis: {
          totalBookings,
          revenue,
          pendingRefunds,
          activeVenues: activeEvents + activeGaming + movieVenues.length + sportVenues.length,
          totalUsers: usersObj.totalUsers || 0,
          freeUsers: usersObj.freeUsers || 0,
          proUsers: usersObj.proUsers || 0,
          totalOrders: orders.totalOrders || 0,
          paidOrders: orders.paidOrders || 0,
          failedOrders: orders.failedOrders || 0,
          refundedOrders: orders.refundedOrders || 0,
          cancelledOrders: orders.cancelledOrders || 0,
          pendingOrders: orders.pendingOrders || 0,
        },
        monthlyRevenue,
        categorySplits: categories.map((item) => ({
          type: item.type,
          label: item.label,
          bookings: item.totalBookings,
          revenue: item.totalSales,
          percent: percent(item.totalBookings, totalBookings),
        })),
        categoryStats: categories,
      },
    });
  } catch (error) {
    console.error("Admin dashboard error:", error);
    res.status(500).json({ success: false, message: "Failed to load admin dashboard" });
  }
};

export const getAdminBookings = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const type = String(req.params.type || "movies").toLowerCase();
    if (!["movies", "sports", "events", "gaming", "trains"].includes(type)) {
      return res.status(400).json({ success: false, message: "Unsupported booking type" });
    }

    const page = Math.max(Number.parseInt(String(req.query.page || "1"), 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || "10"), 10) || 10, 1), 50);
    const status = STATUS_OPTIONS.includes(req.query.status) ? req.query.status : "";
    const theater = String(req.query.theater || "").trim();
    const timeRange = getDateRange(req.query.time);

    const pipeline = type === "sports"
      ? sportBasePipeline()
      : type === "trains"
        ? trainBasePipeline()
        : baseBookingPipeline(TYPE_CONFIG[type]);
    const collection = type === "sports" ? SportBooking : type === "trains" ? TrainBooking : TYPE_CONFIG[type].collection;

    const filters = {};
    if (status) filters.status = status;
    if (theater) filters.theater = theater;
    if (timeRange) filters.createdAt = timeRange;

    const [{ data = [], meta = [], venues = [], stats = [] } = {}] = await collection.aggregate([
      ...pipeline,
      { $match: filters },
      {
        $facet: {
          data: [
            { $sort: { createdAt: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $project: {
                _id: 1,
                title: 1,
                userName: 1,
                userEmail: 1,
                status: 1,
                bookingTime: 1,
                theater: 1,
                ticketCount: 1,
                saleAmount: 1,
                itemId: 1,
                showId: 1,
                matchId: 1,
                sportType: 1,
                league: 1,
                matchNo: 1,
                teams: 1,
                schedule: 1,
                venue: 1,
                date: 1,
                slot: 1,
                seatIds: 1,
                amount: 1,
                coupon: 1,
                couponDiscount: 1,
                rewardPointsRedeemed: 1,
                rewardDiscount: 1,
                paymentId: 1,
                razorpayOrderId: 1,
                showType: 1,
                createdAt: 1,
              },
            },
          ],
          meta: [{ $count: "total" }],
          venues: [{ $group: { _id: "$theater" } }, { $sort: { _id: 1 } }],
          stats: [
            {
              $group: {
                _id: null,
                totalBookings: { $sum: 1 },
                totalTickets: { $sum: "$ticketCount" },
                totalSales: { $sum: "$saleAmount" },
                pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } },
                refunds: { $sum: { $cond: [{ $in: ["$status", ["cancelled", "refunded"]] }, 1, 0] } },
              },
            },
          ],
        },
      },
    ]);

    const total = meta[0]?.total || 0;
    const typeSummary = stats[0] || {};

    res.json({
      success: true,
      data,
      filters: {
        statuses: STATUS_OPTIONS,
        theaters: venues.map((item) => item._id).filter(Boolean),
      },
      stats: {
        totalBookings: typeSummary.totalBookings || 0,
        totalTickets: typeSummary.totalTickets || 0,
        totalSales: money(typeSummary.totalSales),
        pending: typeSummary.pending || 0,
        refunds: typeSummary.refunds || 0,
        averageOrderValue: typeSummary.totalBookings
          ? Math.round(money(typeSummary.totalSales) / typeSummary.totalBookings)
          : 0,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
        hasMore: page * limit < total,
      },
    });
  } catch (error) {
    console.error("Admin bookings error:", error);
    res.status(500).json({ success: false, message: "Failed to load admin bookings" });
  }
};

export const getAdminOrders = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    await syncCancelledTrainRefundPayments();

    const page = Math.max(Number.parseInt(String(req.query.page || "1"), 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || "10"), 10) || 10, 1), 50);
    const paymentStatus = PAYMENT_STATUS_OPTIONS.includes(req.query.status)
      ? req.query.status
      : "";
    const paymentMethod = PAYMENT_METHOD_OPTIONS.includes(req.query.method)
      ? req.query.method
      : "";
    const bookingStatus = STATUS_OPTIONS.includes(req.query.bookingStatus)
      ? req.query.bookingStatus
      : "";
    const bookingType = BOOKING_TYPE_OPTIONS.includes(req.query.type)
      ? req.query.type
      : "";

    const filters = {};
    if (paymentStatus) filters.paymentStatus = paymentStatus;
    if (paymentMethod) filters.paymentMethod = paymentMethod;
    if (bookingStatus) filters.bookingStatus = bookingStatus;
    if (bookingType) filters.bookingType = bookingType;

    const [{ data = [], meta = [], stats = [], methods = [], types = [], byCategory = [], byMethod = [] } = {}] = await Payment.aggregate([
      ...ordersBasePipeline(),
      { $match: filters },
      {
        $facet: {
          data: [
            { $sort: { createdAt: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $project: {
                _id: 1,
                orderId: 1,
                paymentId: 1,
                bookingId: 1,
                userName: 1,
                userEmail: 1,
                bookingStatus: 1,
                totalAmount: 1,
                paymentStatus: 1,
                paymentMethod: 1,
                ticketCount: 1,
                createdDate: 1,
                settledDate: 1,
                bookingType: 1,
                bookingTitle: 1,
                bookingVenue: 1,
                bookingDate: 1,
                bookingSlot: 1,
                seatIds: 1,
                coupon: 1,
                couponDiscount: 1,
                rewardPointsRedeemed: 1,
                rewardDiscount: 1,
                refundId: 1,
                currency: 1,
              },
            },
          ],
          meta: [{ $count: "total" }],
          methods: [{ $group: { _id: "$paymentMethod" } }, { $sort: { _id: 1 } }],
          types: [{ $group: { _id: "$bookingType" } }, { $sort: { _id: 1 } }],
          // Breakdowns are computed over EVERY matching order, not just the
          // current page — a paginated page cannot answer "share by category".
          byCategory: [
            {
              $group: {
                _id: "$bookingType",
                orders: { $sum: 1 },
                tickets: { $sum: "$ticketCount" },
                revenue: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$totalAmount", 0] },
                },
              },
            },
          ],
          byMethod: [
            {
              $group: {
                _id: "$paymentMethod",
                orders: { $sum: 1 },
                revenue: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$totalAmount", 0] },
                },
              },
            },
          ],
          stats: [
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                totalRevenue: {
                  $sum: {
                    $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$totalAmount", 0],
                  },
                },
                failedOrders: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "failed"] }, 1, 0] },
                },
                refundInitiatedOrders: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "refund_initiated"] }, 1, 0] },
                },
                refundedOrders: {
                  $sum: { $cond: [{ $eq: ["$paymentStatus", "refunded"] }, 1, 0] },
                },
                refundedAmount: {
                  $sum: {
                    $cond: [{ $eq: ["$paymentStatus", "refunded"] }, "$totalAmount", 0],
                  },
                },
                cancelledOrders: {
                  $sum: {
                    $cond: [
                      {
                        $or: [
                          { $eq: ["$paymentStatus", "cancelled"] },
                          { $eq: ["$bookingStatus", "cancelled"] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                ticketsSold: { $sum: "$ticketCount" },
              },
            },
          ],
        },
      },
    ]);

    const total = meta[0]?.total || 0;
    const summary = stats[0] || {};

    res.json({
      success: true,
      data,
      filters: {
        statuses: PAYMENT_STATUS_OPTIONS,
        methods: methods.map((item) => item._id).filter(Boolean),
        types: types.map((item) => item._id).filter(Boolean),
      },
      stats: {
        totalOrders: summary.totalOrders || 0,
        totalRevenue: money(summary.totalRevenue),
        failedOrders: summary.failedOrders || 0,
        refundedOrders: summary.refundedOrders || 0,
        refundedAmount: money(summary.refundedAmount),
        refundInitiatedOrders: summary.refundInitiatedOrders || 0,
        cancelledOrders: summary.cancelledOrders || 0,
        paidOrders: Math.max(
          0,
          (summary.totalOrders || 0) -
            ((summary.failedOrders || 0) +
              (summary.refundedOrders || 0) +
              (summary.refundInitiatedOrders || 0) +
              (summary.cancelledOrders || 0))
        ),
        ticketsSold: summary.ticketsSold || 0,
      },
      breakdown: {
        byCategory: byCategory.map((item) => ({
          type: item._id || "unknown",
          orders: item.orders || 0,
          tickets: item.tickets || 0,
          revenue: money(item.revenue),
        })),
        byMethod: byMethod.map((item) => ({
          method: item._id || "unknown",
          orders: item.orders || 0,
          revenue: money(item.revenue),
        })),
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
        hasMore: page * limit < total,
      },
    });
  } catch (error) {
    console.error("Admin orders error:", error);
    res.status(500).json({ success: false, message: "Failed to load admin orders" });
  }
};

export const getAdminUsers = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const page = Math.max(Number.parseInt(String(req.query.page || "1"), 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || "10"), 10) || 10, 1), 50);
    const role = ["user", "admin"].includes(req.query.role) ? req.query.role : "";
    const membership = ["free", "pro"].includes(req.query.membership) ? req.query.membership : "";
    const search = String(req.query.search || "").trim();

    const filters = {};
    if (role) filters.role = role;
    if (membership) filters.membership = membership;
    if (search) {
      filters.$or = [
        { name: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
        { phone: { $regex: search, $options: "i" } },
      ];
    }

    const [{ data = [], meta = [], stats = [] } = {}] = await User.aggregate([
      { $match: filters },
      {
        $facet: {
          data: [
            { $sort: { createdAt: -1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $project: {
                _id: 1,
                name: 1,
                email: 1,
                phone: 1,
                avatar: 1,
                role: 1,
                membership: 1,
                status: { $ifNull: ["$status", "Active"] },
                walletBalance: 1,
                preferences: 1,
                rewardPoints: 1,
                lastLogin: 1,
                createdAt: 1,
                updatedAt: 1,
              },
            },
          ],
          meta: [{ $count: "total" }],
          stats: [
            {
              $group: {
                _id: null,
                totalUsers: { $sum: 1 },
                admins: { $sum: { $cond: [{ $eq: ["$role", "admin"] }, 1, 0] } },
                proMembers: { $sum: { $cond: [{ $eq: ["$membership", "pro"] }, 1, 0] } },
                walletBalance: { $sum: { $ifNull: ["$walletBalance", 0] } },
              },
            },
          ],
        },
      },
    ]);

    const total = meta[0]?.total || 0;
    const summary = stats[0] || {};

    res.json({
      success: true,
      data,
      filters: {
        roles: ["user", "admin"],
        memberships: ["free", "pro"],
      },
      stats: {
        totalUsers: summary.totalUsers || 0,
        admins: summary.admins || 0,
        proMembers: summary.proMembers || 0,
        walletBalance: money(summary.walletBalance),
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
        hasMore: page * limit < total,
      },
    });
  } catch (error) {
    console.error("Admin users error:", error);
    res.status(500).json({ success: false, message: "Failed to load admin users" });
  }
};

function refundError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * Refunds go to the user's wallet only, whatever the payment method was.
 * Nothing is ever sent back through the payment gateway.
 */
export const refundAdminOrder = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const payment = await Payment.findById(req.params.id);
    if (!payment) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (payment.status === "refunded") {
      return res.status(400).json({ success: false, message: "Order already refunded" });
    }

    if (!REFUNDABLE_STATUSES.includes(payment.status)) {
      return res.status(400).json({ success: false, message: "Only a successful payment can be refunded" });
    }

    // Movie, event and gaming bookings all live in the Booking collection.
    const movieBooking = await Booking.findById(payment.bookingId).select("userId");
    const sportBooking = movieBooking
      ? null
      : await SportBooking.findById(payment.bookingId).select("userId");
    const trainBooking = movieBooking || sportBooking
      ? null
      : await TrainBooking.findById(payment.bookingId).select("userId status totalPrice cancellationDetails");
    const booking = movieBooking || sportBooking || trainBooking;

    if (!booking?.userId) {
      return res.status(404).json({ success: false, message: "Booking user not found" });
    }

    // A cancelled train ticket returns the amount fixed at cancellation (75%).
    const dueAmount = trainBooking?.status === "cancelled"
      ? trainBooking.cancellationDetails?.refundAmount ?? Number(trainBooking.totalPrice || 0) * 0.75
      : payment.amount;
    const refundAmount = Number(Number(dueAmount || 0).toFixed(2));
    if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid refund amount" });
    }

    const refundId = `wallet_refund_${payment._id}_${Date.now()}`;
    const session = await Payment.db.startSession();
    let walletBalance = 0;
    let notificationPayload = null;

    try {
      await session.withTransaction(async () => {
        // Claim first. Of two simultaneous requests only one can move the
        // payment out of a refundable status; a later failure rolls it back.
        const claimed = await Payment.findOneAndUpdate(
          { _id: payment._id, status: { $in: REFUNDABLE_STATUSES } },
          { $set: { status: "refunded", refundId } },
          { new: true, session }
        );

        if (!claimed) {
          throw refundError("Order already refunded", 400);
        }

        // The wallet ledger is the second guard, in case something set the
        // payment status back after an earlier refund of this booking.
        const earlierCredit = await WalletTransaction.exists({
          user: booking.userId,
          source: "refund",
          type: "credit",
          $or: [{ payment: payment._id }, { booking: payment.bookingId }],
        }).session(session);

        if (earlierCredit) {
          throw refundError("Order already refunded", 400);
        }

        const user = await User.findByIdAndUpdate(
          booking.userId,
          { $inc: { walletBalance: refundAmount } },
          { new: true, session }
        ).select("walletBalance");

        if (!user) {
          throw refundError("User not found", 404);
        }

        walletBalance = Number(user.walletBalance.toFixed(2));
        const balanceBefore = Number((walletBalance - refundAmount).toFixed(2));

        await WalletTransaction.create(
          [
            {
              user: booking.userId,
              type: "credit",
              source: "refund",
              amount: refundAmount,
              balanceBefore,
              balanceAfter: walletBalance,
              status: "success",
              note: `Refund credited for booking (${payment.bookingId})`,
              booking: payment.bookingId,
              payment: payment._id,
            },
          ],
          { session }
        );

        const message = `₹${refundAmount.toFixed(2)} credited to wallet`;
        const dedupeKey = `refund:${payment._id}`;
        let notification = await Notification.findOne({
          user: booking.userId,
          dedupeKey,
        }).session(session);

        if (!notification) {
          const createdNotifications = await Notification.create(
            [
              {
                user: booking.userId,
                type: "wallet_refund",
                title: "Refund successful",
                message,
                amount: refundAmount,
                metadata: {
                  bookingId: String(payment.bookingId),
                  paymentId: String(payment._id),
                  refundId,
                },
                dedupeKey,
              },
            ],
            { session }
          );
          notification = createdNotifications[0];
        }

        notificationPayload = {
          id: String(notification._id),
          type: notification.type,
          title: notification.title,
          message: notification.message,
          amount: notification.amount,
          metadata: notification.metadata || {},
          readAt: notification.readAt,
          createdAt: notification.createdAt,
        };

        await TrainBooking.findByIdAndUpdate(
          payment.bookingId,
          { $set: { "cancellationDetails.refundStatus": "processed" } },
          { session }
        );
      });
    } finally {
      session.endSession();
    }

    emitAppEvent("wallet:refunded", {
      userId: String(booking.userId),
      amount: refundAmount,
      bookingId: String(payment.bookingId),
    });

    if (notificationPayload) {
      emitUserNotification(booking.userId, notificationPayload);
    }

    res.json({
      success: true,
      message: "Order marked as refunded and credited to wallet",
      walletBalance,
    });
  } catch (error) {
    console.error("Admin refund error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Failed to refund order",
    });
  }
};

export const updateUserStatus = async (req, res) => {
  if (!requireAdmin(req, res)) return;

  try {
    const { userId } = req.params;
    const { status, email } = req.body || {};

    if (!["Active", "Suspended", "Deactivated"].includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status value" });
    }

    let user;
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      user = await User.findById(userId);
    } else if (email) {
      user = await User.findOne({ email: String(email).toLowerCase().trim() });
    }

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const reqUser = req.user;
    if (reqUser?.email && user.email?.toLowerCase() === reqUser.email.toLowerCase()) {
      return res.status(403).json({ success: false, message: "You cannot change your own admin account status" });
    }
    if (user.role === "admin" && status !== "Active") {
      return res.status(403).json({ success: false, message: "Admin accounts cannot be suspended or deactivated" });
    }

    user.status = status;
    if (status === "Suspended" || status === "Deactivated") {
      user.refreshToken = null;
      user.tokenVersion = (user.tokenVersion || 0) + 1;
    }
    await user.save();

    res.json({
      success: true,
      message: `User status updated to ${status}`,
      user: {
        id: user._id,
        email: user.email,
        status: user.status,
      },
    });
  } catch (error) {
    console.error("Update user status error:", error);
    res.status(500).json({ success: false, message: "Failed to update user status" });
  }
};
