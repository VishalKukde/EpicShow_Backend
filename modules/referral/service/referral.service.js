import crypto from "crypto";
import mongoose from "mongoose";
import User from "../../user/model/User.js";
import Booking from "../../movies/models/Booking.js";
import Payment from "../../movies/models/Payment.js";
import Event from "../../event/models/Event.js";
import Gaming from "../../gaming/models/Gaming.js";
import { loadBookingView } from "../../alerts/services/booking-view.service.js";
import { creditRefundToWallet as creditWallet } from "../../wallet/service/wallet-refund.service.js";
import { onAppEvent } from "../../../utils/appEvents.js";

// No 0/O or 1/I/L, so a code survives being read out or retyped.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

/** REFERRAL_REWARD_AMOUNT, default 50. 0 switches rewards off. */
export const getReferralRewardAmount = () => {
  const raw = (process.env.REFERRAL_REWARD_AMOUNT || "").trim();
  const value = raw ? Number(raw) : 50;
  if (!Number.isFinite(value)) return 50;
  // Wallet transactions start at 1.
  return value >= 1 ? Number(value.toFixed(2)) : 0;
};

const newCode = () =>
  Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("");

/** The user's permanent code, created on first request. */
export const ensureReferralCode = async (userId) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const user = await User.findById(userId).select("referralCode").lean();
    if (!user) return null;
    if (user.referralCode) return user.referralCode;

    try {
      // Only fills an empty slot, so two requests cannot replace each other's code.
      await User.updateOne(
        { _id: userId, referralCode: { $exists: false } },
        { $set: { referralCode: newCode() } }
      );
    } catch (error) {
      if (error.code !== 11000) throw error; // code taken: try another
    }
  }
  throw new Error("Could not create a referral code");
};

/** Same inbox written differently: "+tag" suffixes, and dots on Gmail. */
const canonicalEmail = (email) => {
  const [local = "", domain = ""] = String(email || "").trim().toLowerCase().split("@");
  const base = local.split("+")[0];
  const isGmail = domain === "gmail.com" || domain === "googlemail.com";
  return isGmail ? `${base.replace(/\./g, "")}@gmail.com` : `${base}@${domain}`;
};

/**
 * Referral fields for a new account. Everything is derived here from the code;
 * an unknown code or a self-referral is ignored rather than blocking sign-up.
 */
export const resolveReferral = async (referralCode, newEmail) => {
  if (typeof referralCode !== "string") return {};
  const code = referralCode.trim().toUpperCase();
  if (!code || code.length > 20) return {};

  const referrer = await User.findOne({ referralCode: code }).select("email status").lean();
  if (!referrer || (referrer.status && referrer.status !== "Active")) return {};
  if (canonicalEmail(referrer.email) === canonicalEmail(newEmail)) return {};

  return { referredBy: referrer._id, referralRewardStatus: "pending" };
};

/*
 * Reward life cycle of a referred user (referralRewardStatus):
 *   pending  -> awaiting    a qualifying booking is confirmed (nothing is paid yet)
 *   awaiting -> pending     that booking was cancelled or refunded
 *   awaiting -> rewarded    the show or journey has started and it is still paid
 *   pending / awaiting -> ineligible
 */

// Covers a cancellation that was accepted just before the start and commits after it.
const START_GRACE_MS = 5 * 60 * 1000;
const PAID_STATUS = { movie: "paid", event: "paid", gaming: "paid", sport: "paid", train: "confirmed" };
const IST_OFFSET_MINUTES = 330;

/** Only referrals created by this feature. */
const OWN_REFERRAL = { referredBy: { $exists: true } };

/** When the booked show or journey counts as started, or null if unreadable. */
const resolveStart = async (view) => {
  if (!view.startsAt) return null;
  let start = view.startsAt.getTime();

  if (view.category === "train") {
    // Train cancellation reads the departure as server-local time, so on a UTC
    // host it stays open after the IST departure. Wait until it has closed too.
    const offset = IST_OFFSET_MINUTES + view.startsAt.getTimezoneOffset();
    start = Math.max(start, start + offset * 60 * 1000);
  }

  if (view.category === "event" || view.category === "gaming") {
    // The booked date comes from the client; never pay before the listing opens.
    const booking = await Booking.findById(view.bookingId).select("itemId").lean();
    const Model = view.category === "event" ? Event : Gaming;
    const item = mongoose.isValidObjectId(booking?.itemId)
      ? await Model.findById(booking.itemId).select("startDateTime").lean()
      : null;
    if (item?.startDateTime) start = Math.max(start, new Date(item.startDateTime).getTime());
  }

  return new Date(start);
};

/** The booking if it belongs to the user and is still paid for, otherwise null. */
const inspectBooking = async ({ userId, bookingId, category }) => {
  const view = await loadBookingView(bookingId, category);
  if (!view || view.userId !== String(userId) || view.status !== PAID_STATUS[view.category]) {
    return null;
  }

  // An admin refund marks the payment and can leave the booking "paid".
  const refunded = await Payment.exists({
    bookingId: view.bookingId,
    status: { $in: ["refunded", "refund_initiated"] },
  });
  if (refunded) return null;

  return { paid: Number(view.amount || 0), startsAt: await resolveStart(view) };
};

/** Drops the claimed booking so that a later one can qualify. */
const releaseClaim = (userId, bookingId) =>
  User.updateOne(
    { _id: userId, ...OWN_REFERRAL, referralRewardStatus: "awaiting", referralBookingId: String(bookingId) },
    {
      $set: { referralRewardStatus: "pending", referralReleasedAt: new Date() },
      $unset: { referralBookingId: 1, referralBookingCategory: 1, referralDueAt: 1 },
    }
  );

const creditBoth = async ({ referee, reward }) => {
  const session = await mongoose.startSession();
  try {
    // Claim and both credits commit together or not at all.
    await session.withTransaction(async () => {
      const claim = await User.updateOne(
        {
          _id: referee._id,
          ...OWN_REFERRAL,
          referralRewardStatus: "awaiting",
          referralBookingId: referee.referralBookingId,
        },
        {
          $set: {
            referralRewardStatus: "rewarded",
            referralRewardAmount: reward,
            referralRewardedAt: new Date(),
          },
        },
        { session }
      );
      if (claim.modifiedCount !== 1) return;

      await creditWallet({
        userId: referee._id,
        amount: reward,
        source: "referral",
        note: "Referral reward for your first booking",
        session,
      });
      await creditWallet({
        userId: referee.referredBy,
        amount: reward,
        source: "referral",
        note: "Referral reward: your friend's first booking",
        session,
      });
    });
  } finally {
    await session.endSession();
  }
};

/**
 * Moves one "awaiting" referral forward: releases it, waits, or pays it.
 * Safe to call repeatedly and concurrently. Returns "released" if the booking
 * no longer counts.
 */
const settleReferral = async (referee) => {
  const reward = getReferralRewardAmount();
  if (!reward) return "waiting";

  const booking = await inspectBooking({
    userId: referee._id,
    bookingId: referee.referralBookingId,
    category: referee.referralBookingCategory,
  });
  if (!booking || booking.paid < reward) {
    await releaseClaim(referee._id, referee.referralBookingId);
    return "released";
  }
  if (!booking.startsAt) return "waiting";

  const dueAt = new Date(booking.startsAt.getTime() + START_GRACE_MS);
  if (dueAt.getTime() > Date.now()) {
    // The job selects by due date, so follow a show that was moved.
    if (dueAt.getTime() !== referee.referralDueAt?.getTime()) {
      await User.updateOne(
        { _id: referee._id, referralRewardStatus: "awaiting", referralBookingId: referee.referralBookingId },
        { $set: { referralDueAt: dueAt } }
      );
    }
    return "waiting";
  }

  const referrer = await User.findById(referee.referredBy).select("status").lean();
  const referrerCanEarn =
    referrer &&
    String(referrer._id) !== String(referee._id) &&
    (!referrer.status || referrer.status === "Active");

  if (!referrerCanEarn) {
    await User.updateOne(
      { _id: referee._id, referralRewardStatus: "awaiting" },
      { $set: { referralRewardStatus: "ineligible" } }
    );
    return "closed";
  }

  await creditBoth({ referee, reward });
  return "paid";
};

/** Settles the "awaiting" referrals matching `filter`; one failure does not stop the rest. */
export const settleReferrals = async (filter = {}) => {
  const awaiting = await User.find({ $and: [filter, OWN_REFERRAL, { referralRewardStatus: "awaiting" }] })
    .select("referredBy referralBookingId referralBookingCategory referralDueAt")
    .sort({ referralDueAt: 1 })
    .limit(100);

  for (const referee of awaiting) {
    try {
      await settleReferral(referee);
    } catch (error) {
      console.error(`Referral reward for user ${referee._id} failed:`, error);
    }
  }
};

/**
 * Records the referred user's qualifying booking. The first booking decides: if
 * it is smaller than the reward, the referral ends. After a cancelled claim,
 * smaller bookings are skipped and a later one can still qualify.
 */
export const handleReferralBooking = async ({ userId, bookingId, category } = {}) => {
  const reward = getReferralRewardAmount();
  if (!reward || !mongoose.isValidObjectId(userId)) return;

  const findReferee = () =>
    User.findOne({
      _id: userId,
      ...OWN_REFERRAL,
      referralRewardStatus: { $in: ["pending", "awaiting"] },
    }).select("referredBy referralRewardStatus referralReleasedAt referralBookingId referralBookingCategory referralDueAt");

  let referee = await findReferee();
  if (referee?.referralRewardStatus === "awaiting") {
    // An earlier booking holds the claim; this one only counts if that is gone.
    if ((await settleReferral(referee)) !== "released") return;
    referee = await findReferee();
  }
  if (referee?.referralRewardStatus !== "pending") return;

  const booking = await inspectBooking({ userId, bookingId, category });
  if (!booking) return;

  const pending = { _id: referee._id, referralRewardStatus: "pending" };
  if (booking.paid < reward) {
    if (!referee.referralReleasedAt) {
      await User.updateOne(pending, { $set: { referralRewardStatus: "ineligible" } });
    }
    return;
  }
  if (!booking.startsAt) return;

  await User.updateOne(pending, {
    $set: {
      referralRewardStatus: "awaiting",
      referralBookingId: String(bookingId),
      referralBookingCategory: category,
      referralDueAt: new Date(booking.startsAt.getTime() + START_GRACE_MS),
    },
  });
};

const handleReferralCancellation = async ({ userId, bookingId } = {}) => {
  if (!mongoose.isValidObjectId(userId)) return;
  await releaseClaim(userId, bookingId);
};

export const initializeReferralRewards = () => {
  onAppEvent("booking:confirmed", handleReferralBooking);
  onAppEvent("booking:cancelled", handleReferralCancellation);
};
