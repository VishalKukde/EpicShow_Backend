import crypto from "crypto";
import mongoose from "mongoose";
import { razorpay } from "../../../config/razorpay.js";
import { escapeHtml, sendEmail } from "../../../utils/email.js";
import { emitAppEvent } from "../../../utils/appEvents.js";
import { consumePaymentOrder, recordPaymentOrder } from "../../../utils/paymentOrder.js";
import User from "../../user/model/User.js";
import { WalletTransaction } from "../../wallet/model/WalletTransaction.js";
import { creditRefundToWallet } from "../../wallet/service/wallet-refund.service.js";
import Split from "../model/Split.js";
import { describeSplitBooking, findSplitBooking } from "../service/split.service.js";

const MAX_FRIENDS = 9;
const MAX_INVITES_PER_BOOKING = 15;
const MIN_SHARE_PAISE = 100; // Wallet transactions start at ₹1.
const EMAIL_PATTERN = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const CLOSED_MESSAGE = "This request is closed or already paid";

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

const rupees = (paise) => Number((paise / 100).toFixed(2));

const shareLink = (token) =>
  `${(process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "")}/split/${token}`;

const toOrganiserView = (split, info) => {
  const current = (split?.shares || []).filter((share) => share.status !== "revoked");
  const paidCount = current.filter((share) => share.status === "paid").length;
  const invitesLeft = Math.max(MAX_INVITES_PER_BOOKING - (split?.invitesSent || 0), 0);
  const maxFriends = Math.max(Math.min(info.seatCount - 1, MAX_FRIENDS, invitesLeft), 0);

  return {
    canCreate: info.upcoming && maxFriends > 0 && paidCount === 0,
    closed: !info.live,
    paidAmount: rupees(info.paidPaise),
    maxFriends,
    shares: current.map((share) => {
      const open = share.status === "pending" && info.live;
      return {
        id: String(share._id),
        email: share.email,
        amount: rupees(share.amountPaise),
        status: share.status === "paid" ? "paid" : open ? "pending" : "closed",
        paidAt: share.paidAt,
        link: open ? shareLink(share.token) : null,
      };
    }),
  };
};

const loadOwnBooking = async (req) => {
  const info = await findSplitBooking(req.params.bookingId);
  if (!info || info.ownerId !== String(req.user.id)) throw fail("Booking not found", 404);
  return info;
};

// GET /splits/booking/:bookingId
export const getBookingSplit = async (req, res) => {
  const info = await loadOwnBooking(req);
  const split = await Split.findOne({ bookingId: String(info.booking._id) }).lean();
  res.json(toOrganiserView(split, info));
};

const parseEmails = (value, ownEmail) => {
  if (!Array.isArray(value) || value.length === 0) throw fail("Add at least one email address");

  const emails = value.map((entry) => String(entry || "").trim().toLowerCase());

  if (emails.some((email) => email.length > 254 || !EMAIL_PATTERN.test(email))) {
    throw fail("Enter valid email addresses");
  }
  if (new Set(emails).size !== emails.length) throw fail("Each friend can only be added once");
  if (emails.includes(String(ownEmail).toLowerCase())) {
    throw fail("You cannot send a request to yourself");
  }

  return emails;
};

const sendInvite = ({ share, split, organiserName }) => {
  const name = escapeHtml(organiserName);
  const amount = `₹${rupees(share.amountPaise).toFixed(2)}`;
  const link = escapeHtml(shareLink(share.token));

  return sendEmail({
    to: share.email,
    subject: "A friend asked you to split a booking on EpicShow",
    html: `
      <p>${name} booked <strong>${escapeHtml(split.title)}</strong> (${escapeHtml(split.when)}) and asked you to pay your share of <strong>${amount}</strong>.</p>
      <p><a href="${link}">Pay your share</a></p>
      <p>This link is private, so please do not forward it. If you do not know ${name}, ignore this email.</p>
    `,
  });
};

// POST /splits/booking/:bookingId { emails }
// Replaces an earlier split, as long as nobody has paid into it.
export const createSplit = async (req, res) => {
  const info = await loadOwnBooking(req);

  if (!info.upcoming) throw fail("Only a paid, upcoming booking can be split");
  if (info.seatCount < 2) throw fail("A booking needs at least 2 seats to be split");

  const emails = parseEmails(req.body?.emails, req.user.email);
  const maxFriends = Math.min(info.seatCount - 1, MAX_FRIENDS);

  if (emails.length > maxFriends) {
    throw fail(`You can invite up to ${maxFriends} friends for this booking`);
  }

  // Equal shares between the friends and the organiser, who keeps the remainder.
  const amountPaise = Math.floor(info.paidPaise / (emails.length + 1));
  if (amountPaise < MIN_SHARE_PAISE) throw fail("Each share must be at least ₹1");

  const bookingId = String(info.booking._id);
  const existing = await Split.findOne({ bookingId }).lean();

  if (existing?.shares.some((share) => share.status === "paid")) {
    throw fail("A friend has already paid, so this split can no longer be changed", 409);
  }
  if ((existing?.invitesSent || 0) + emails.length > MAX_INVITES_PER_BOOKING) {
    throw fail("You have reached the invite limit for this booking", 429);
  }

  const shares = emails.map((email) => ({
    token: crypto.randomBytes(32).toString("hex"),
    email,
    amountPaise,
  }));
  let split;

  if (existing) {
    split = await Split.findOneAndUpdate(
      // Refused if the split changed, or a share was paid, since it was read.
      { _id: existing._id, __v: existing.__v, "shares.status": { $ne: "paid" } },
      {
        $set: {
          shares: [...existing.shares.map((share) => ({ ...share, status: "revoked" })), ...shares],
        },
        $inc: { invitesSent: shares.length, __v: 1 },
      },
      { new: true }
    );
    if (!split) throw fail("This split just changed. Please reload and try again", 409);
  } else {
    // A simultaneous request hits the unique bookingId and gets a 409.
    split = await Split.create({
      bookingId,
      organiserId: String(req.user.id),
      ...(await describeSplitBooking(info)),
      invitesSent: shares.length,
      shares,
    });
  }

  const organiserName = String(req.user.name || "A friend").slice(0, 60);
  const sent = await Promise.all(
    split.shares
      .filter((share) => share.status === "pending")
      .map((share) => sendInvite({ share, split, organiserName }))
  );

  res.status(201).json({
    ...toOrganiserView(split.toObject(), info),
    emailsSent: sent.filter(Boolean).length,
  });
};

const findShare = async (token, session = null) => {
  const split = await Split.findOne({ "shares.token": String(token) }).session(session).lean();
  const share = split?.shares.find((entry) => entry.token === token);
  return share ? { split, share } : null;
};

// GET /splits/pay/:token
export const getShare = async (req, res) => {
  const found = await findShare(req.params.token);
  if (!found) throw fail("This payment link is not valid", 404);

  const { split, share } = found;
  const userId = String(req.user.id);
  const info = await findSplitBooking(split.bookingId);
  const organiser = await User.findById(split.organiserId).select("name").lean();
  const open = share.status === "pending" && info?.live && organiser;

  res.json({
    organiserName: organiser?.name || "Your friend",
    title: split.title,
    when: split.when,
    amount: rupees(share.amountPaise),
    status: share.status === "paid" ? "paid" : open ? "pending" : "closed",
    isOrganiser: split.organiserId === userId,
    paidByYou: share.payerId === userId,
    walletBalance: Number((req.user.walletBalance ?? 0).toFixed(2)),
  });
};

/** The share a caller is about to pay. Throws when it cannot take a payment. */
const findPayableShare = async (token, payerId) => {
  const found = await findShare(token);
  if (!found) throw fail("This payment link is not valid", 404);
  if (found.split.organiserId === payerId) throw fail("You cannot pay your own split request");

  const info = await findSplitBooking(found.split.bookingId);
  if (found.share.status !== "pending" || !info?.live) throw fail(CLOSED_MESSAGE, 409);

  return found;
};

/**
 * Claim a share and credit the organiser. Call inside a transaction.
 * Returns null, having changed nothing, when the share cannot take a payment.
 */
const settleShare = async ({ token, payerId, method, paymentId, session }) => {
  const found = await findShare(token, session);
  if (!found || found.split.organiserId === payerId) return null;

  const { split, share } = found;
  const info = await findSplitBooking(split.bookingId, session);
  if (!info?.live) return null;

  const organiserExists = await User.exists({ _id: split.organiserId }).session(session);
  if (!organiserExists) return null;

  // The claim: of two payments for one share only one can match "pending".
  const claimed = await Split.findOneAndUpdate(
    { _id: split._id, shares: { $elemMatch: { _id: share._id, status: "pending" } } },
    {
      $set: {
        "shares.$.status": "paid",
        "shares.$.payerId": payerId,
        "shares.$.paidAt": new Date(),
        "shares.$.method": method,
        "shares.$.paymentId": paymentId,
      },
    },
    { new: true, session }
  );
  if (!claimed) return null;

  const amount = rupees(share.amountPaise);
  const organiser = await User.findByIdAndUpdate(
    split.organiserId,
    { $inc: { walletBalance: amount } },
    { new: true, session }
  ).select("walletBalance");
  const balanceAfter = Number(organiser.walletBalance.toFixed(2));

  // Not a "refund" source: admin refunds treat those as the booking being refunded.
  await WalletTransaction.create(
    [
      {
        user: split.organiserId,
        type: "credit",
        source: "split_share",
        amount,
        balanceBefore: Number((balanceAfter - amount).toFixed(2)),
        balanceAfter,
        status: "success",
        note: `Split share from ${share.email} for ${split.title}`,
        booking: split.bookingId,
      },
    ],
    { session }
  );

  return { amount, title: split.title };
};

// POST /splits/pay/:token/wallet
export const payShareWithWallet = async (req, res) => {
  const payerId = String(req.user.id);
  const { token } = req.params;
  await findPayableShare(token, payerId);

  const session = await mongoose.startSession();
  let walletBalance = 0;

  try {
    await session.withTransaction(async () => {
      const settled = await settleShare({
        token,
        payerId,
        method: "wallet",
        paymentId: `split_wallet_${new mongoose.Types.ObjectId()}`,
        session,
      });
      if (!settled) throw fail(CLOSED_MESSAGE, 409);

      const { amount, title } = settled;
      const payer = await User.findOneAndUpdate(
        { _id: payerId, walletBalance: { $gte: amount } },
        { $inc: { walletBalance: -amount } },
        { new: true, session }
      ).select("walletBalance");
      // Throwing rolls the claim and the organiser's credit back.
      if (!payer) throw fail("Insufficient wallet balance");

      walletBalance = Number(payer.walletBalance.toFixed(2));
      await WalletTransaction.create(
        [
          {
            user: payerId,
            type: "debit",
            source: "booking_payment",
            amount,
            balanceBefore: Number((walletBalance + amount).toFixed(2)),
            balanceAfter: walletBalance,
            status: "success",
            note: `Your share for ${title}`,
          },
        ],
        { session }
      );
    });
  } finally {
    await session.endSession();
  }

  res.json({ success: true, walletBalance });
};

// POST /splits/pay/:token/order
export const createShareOrder = async (req, res) => {
  const payerId = String(req.user.id);
  const { token } = req.params;
  const { share } = await findPayableShare(token, payerId);

  const order = await razorpay.orders.create({
    amount: share.amountPaise,
    currency: "INR",
    receipt: `split_${share._id}`,
  });

  await recordPaymentOrder({
    orderId: order.id,
    userId: payerId,
    purpose: "split",
    refId: token,
    amountPaise: share.amountPaise,
  });

  res.json({ orderId: order.id, amountPaise: share.amountPaise, currency: "INR" });
};

// POST /splits/pay/:token/verify
export const verifyShareOrder = async (req, res) => {
  const payerId = String(req.user.id);
  const { token } = req.params;
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

  const session = await mongoose.startSession();
  let result;

  try {
    await session.withTransaction(async () => {
      // Each order is used once, so the money moves once: to the organiser, or
      // back to the payer when the share can no longer be paid.
      const order = await consumePaymentOrder({
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        signature: razorpay_signature,
        userId: payerId,
        purpose: "split",
        refId: token,
        session,
      });

      const settled = await settleShare({
        token,
        payerId,
        method: "razorpay",
        paymentId: razorpay_payment_id,
        session,
      });

      if (settled) {
        result = { success: true };
        return;
      }

      const amount = rupees(order.amountPaise);
      const walletBalance = await creditRefundToWallet({
        userId: payerId,
        amount,
        note: `Returned: split request already closed (${razorpay_payment_id})`,
        session,
      });

      result = {
        success: false,
        refundedToWallet: true,
        refundedAmount: amount,
        walletBalance,
        message: `${CLOSED_MESSAGE}. ₹${amount.toFixed(2)} has been added to your wallet.`,
      };
    });
  } finally {
    await session.endSession();
  }

  // No bookingId: the booking belongs to the organiser, not to this payer.
  if (result.refundedToWallet) {
    emitAppEvent("wallet:refunded", {
      userId: payerId,
      amount: result.refundedAmount,
      bookingId: null,
    });
  }

  res.status(result.success ? 200 : 409).json(result);
};
