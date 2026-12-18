// Sales and settlement maths. Reads the existing Booking/Payment records and
// never writes to them.
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import Event from "../../event/models/Event.js";
import OrganizerPayout from "../models/OrganizerPayout.js";

export const money = (value) => Math.round(Number(value || 0) * 100) / 100;

export const orgListingIds = async (organizationId) =>
  (await Event.find({ organizationId, lifecycle: { $exists: true } }).select("_id").lean()).map((e) => String(e._id));

/** Paid event bookings for the given listings, optionally within a period. */
const paidMatch = (listingIds, { from, to } = {}) => ({
  showType: "event",
  status: "paid",
  itemId: { $in: listingIds },
  ...(from || to ? { createdAt: { ...(from && { $gte: from }), ...(to && { $lt: to }) } } : {}),
});

const TICKETS = { $max: [{ $size: { $ifNull: ["$seatIds", []] } }, 1] };

export const salesSummary = async (listingIds, range = {}) => {
  if (!listingIds.length) return { grossSales: 0, bookings: 0, tickets: 0 };
  const [row] = await Booking.aggregate([
    { $match: paidMatch(listingIds, range) },
    { $group: { _id: null, gross: { $sum: "$amount" }, bookings: { $sum: 1 }, tickets: { $sum: TICKETS } } },
  ]);
  return { grossSales: money(row?.gross), bookings: row?.bookings || 0, tickets: row?.tickets || 0 };
};

/**
 * Refunds on bookings made before the period, i.e. sales an earlier settlement
 * already counted. Refunds inside the period never reach gross (their booking
 * is no longer "paid").
 */
export const refundAdjustments = async (listingIds, { from, to }) => {
  if (!listingIds.length) return 0;
  const old = await Booking.find({ showType: "event", itemId: { $in: listingIds }, createdAt: { $lt: from } })
    .select("_id")
    .lean();
  if (!old.length) return 0;
  const [row] = await Payment.aggregate([
    {
      $match: {
        bookingId: { $in: old.map((b) => b._id) },
        status: { $in: ["refunded", "refund_initiated"] },
        updatedAt: { $gte: from, $lt: to },
      },
    },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);
  return money(row?.total);
};

/** Commission is charged on gross sales less refunds; deductions come off the payable amount. */
export const computePayout = ({ grossSales, refundAdjustments: refunds, rate, deductions = 0 }) => {
  const base = Math.max(grossSales - refunds, 0);
  const commission = money((base * rate) / 100);
  const netPayable = money(grossSales - refunds - commission - deductions);
  return { commission, netPayable };
};

/** Paid-out, pending and unsettled money for one organization. */
export const earningsFor = async (organization, rate) => {
  const ids = await orgListingIds(organization._id);
  const sales = await salesSummary(ids);
  const payouts = await OrganizerPayout.find({ organizationId: organization._id }).sort({ periodEnd: -1 }).lean();
  const sum = (status) => money(payouts.filter((p) => p.status === status).reduce((t, p) => t + p.netPayable, 0));
  const settledGross = money(payouts.filter((p) => p.status !== "cancelled").reduce((t, p) => t + p.grossSales, 0));
  const unsettledGross = Math.max(money(sales.grossSales - settledGross), 0);
  return {
    commissionRate: rate,
    grossSales: sales.grossSales,
    bookings: sales.bookings,
    tickets: sales.tickets,
    unsettledGross,
    estimatedUnsettledNet: money(unsettledGross - (unsettledGross * rate) / 100),
    pending: sum("pending"),
    processing: sum("processing"),
    paid: sum("paid"),
    failed: sum("failed"),
    payouts,
  };
};

export const trend = async (listingIds, days = 30) => {
  if (!listingIds.length) return [];
  const since = new Date(Date.now() - days * 86400000);
  return Booking.aggregate([
    { $match: paidMatch(listingIds, { from: since }) },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "Asia/Kolkata" } },
        revenue: { $sum: "$amount" },
        bookings: { $sum: 1 },
        tickets: { $sum: TICKETS },
      },
    },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, date: "$_id", revenue: 1, bookings: 1, tickets: 1 } },
  ]);
};
