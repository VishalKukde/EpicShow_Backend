import crypto from "crypto";
import mongoose from "mongoose";
import asyncHandler from "../../../utils/asyncHandler.js";
import {
  cancelSubscription,
  createSubscription,
  createSubscriptionWithWallet,
  getNewPlanEndDate,
  getPlanBillingDetails,
  getSubscriptionStatus,
  markSubscriptionPastDueByExternalId,
  syncMembership,
} from "../service/subscription.service.js";
import Subscription from "../model/Subscription.js";
import SubscriptionCheckout from "../model/SubscriptionCheckout.js";
import Payment from "../../movies/models/Payment.js";
import User from "../../user/model/User.js";
import { WalletTransaction } from "../../wallet/model/WalletTransaction.js";
import { razorpay } from "../../../config/razorpay.js";
import { creditRefundToWallet } from "../../wallet/service/wallet-refund.service.js";
import { emitAppEvent } from "../../../utils/appEvents.js";
import {
  consumePaymentOrder,
  recordPaymentOrder,
  signPaymentOrder,
} from "../../../utils/paymentOrder.js";
import PaymentOrder from "../../../models/PaymentOrder.js";

function getUserId(req) {
  return req.user?._id || req.user?.id;
}

function createHttpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function assertNoActiveSubscription(userId, session = null) {
  const activeSubscription = await Subscription.exists({
    userId,
    status: "active",
    endDate: { $gt: new Date() },
  }).session(session);

  if (activeSubscription) {
    throw createHttpError("User already has an active subscription", 409);
  }
}

function verifyRazorpayWebhook(req) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_SECRET;

  if (!secret) {
    const error = new Error("Razorpay webhook secret is not configured");
    error.statusCode = 500;
    throw error;
  }

  const signature = req.headers["x-razorpay-signature"];
  const body = Buffer.isBuffer(req.body)
    ? req.body
    : Buffer.from(JSON.stringify(req.body || {}));

  const expected = crypto
    .createHmac("sha256", secret)
    .update(body)
    .digest("hex");

  const signatureBuffer = Buffer.from(String(signature || ""), "hex");
  const expectedBuffer = Buffer.from(expected, "hex");

  if (
    signatureBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    const error = new Error("Invalid Razorpay webhook signature");
    error.statusCode = 400;
    throw error;
  }

  return JSON.parse(body.toString("utf8"));
}

function resolveWebhookSubscriptionEntity(payload) {
  return payload?.payload?.subscription?.entity || payload?.subscription || null;
}

function resolveWebhookPaymentEntity(payload) {
  return payload?.payload?.payment?.entity || payload?.payment || null;
}

function resolveWebhookUserId(payload) {
  const subscription = resolveWebhookSubscriptionEntity(payload);
  const payment = resolveWebhookPaymentEntity(payload);

  return (
    subscription?.notes?.userId ||
    subscription?.notes?.user_id ||
    payment?.notes?.userId ||
    payment?.notes?.user_id ||
    null
  );
}

export const upgradeSubscription = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const plan = req.body?.plan || "pro";
  const paymentMethod = req.body?.paymentMethod || "wallet";
  const billing = getPlanBillingDetails(req.body?.billingCycle);

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  // Card/UPI purchases only activate through /subscription/checkout/*, which
  // verifies the payment. This endpoint charges the wallet and nothing else.
  if (paymentMethod !== "wallet") {
    return res.status(400).json({ message: "Unsupported payment method" });
  }

  const result = await createSubscriptionWithWallet(userId, plan, {
    amount: billing.amount,
    durationDays: billing.durationDays,
    billingCycle: billing.cycle,
  });

  res.status(201).json({
    message: "Subscription upgraded successfully",
    membership: "pro",
    subscription: result.subscription,
    walletBalance: result.walletBalance,
    chargedAmount: billing.amount,
  });
});

export const cancelUserSubscription = asyncHandler(async (req, res) => {
  const userId = getUserId(req);

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const subscription = await cancelSubscription(userId, {
    reason: req.body?.reason,
  });

  res.json({
    message: "Subscription cancelled. Pro access remains until expiry.",
    membership: "pro",
    subscription,
  });
});

export const getCurrentSubscriptionStatus = asyncHandler(async (req, res) => {
  const userId = getUserId(req);

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const notice = await settleRecentCheckouts(userId);
  const status = await getSubscriptionStatus(userId);
  const subscriptionId = status.subscription?._id;
  const [payment, checkout] = subscriptionId
    ? await Promise.all([
        Payment.findOne({ subscriptionId }).select("amount method createdAt").lean(),
        SubscriptionCheckout.findOne({ subscriptionId }).select("billingCycle").lean(),
      ])
    : [null, null];

  res.json({
    ...status,
    billingCycle: checkout?.billingCycle || status.subscription?.metadata?.billingCycle || null,
    payment: payment
      ? { amount: payment.amount, method: payment.method || null, paidAt: payment.createdAt }
      : null,
    notice,
  });
});

export const prepareSubscriptionCheckout = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const billing = getPlanBillingDetails(req.body?.billingCycle);

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  await assertNoActiveSubscription(userId);

  res.json({
    plan: "pro",
    billingCycle: billing.cycle,
    amount: billing.amount,
    currency: "INR",
    durationDays: billing.durationDays,
    validUntil: await getNewPlanEndDate(userId, billing.durationDays),
  });
});

export const createSubscriptionCheckoutOrder = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const billing = getPlanBillingDetails(req.body?.billingCycle);

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  await assertNoActiveSubscription(userId);

  const checkout = await SubscriptionCheckout.create({
    userId,
    plan: "pro",
    billingCycle: billing.cycle,
    amount: billing.amount,
    currency: "INR",
    status: "pending",
    metadata: {
      durationDays: billing.durationDays,
    },
  });

  const order = await razorpay.orders.create({
    amount: Math.round(billing.amount * 100),
    currency: "INR",
    receipt: `sub_${checkout._id}`,
    notes: {
      type: "subscription",
      checkoutId: String(checkout._id),
      userId: String(userId),
      billingCycle: billing.cycle,
    },
  });

  checkout.razorpayOrderId = order.id;
  await checkout.save();

  await recordPaymentOrder({
    orderId: order.id,
    userId,
    purpose: "subscription",
    refId: checkout._id,
    amountPaise: Math.round(billing.amount * 100),
  });

  res.status(201).json({
    checkoutId: checkout._id,
    razorpayOrderId: order.id,
    amount: billing.amount,
    currency: "INR",
    billingCycle: billing.cycle,
  });
});

// The money was captured but Pro cannot be activated: record the payment and put
// the amount in the user's wallet.
async function refundSubscriptionPaymentToWallet({
  checkoutId,
  userId,
  orderId,
  paymentId,
  signature,
  method,
  currency,
  reason,
}) {
  const session = await mongoose.startSession();
  let result;

  try {
    await session.withTransaction(async () => {
      const order = await consumePaymentOrder({
        orderId,
        paymentId,
        signature,
        userId,
        purpose: "subscription",
        refId: checkoutId,
        session,
      });
      const amount = Number((order.amountPaise / 100).toFixed(2));

      await SubscriptionCheckout.updateOne(
        { _id: checkoutId, userId, status: "pending" },
        { $set: { status: "failed" } },
        { session }
      );

      const [payment] = await Payment.create(
        [
          {
            paymentFor: "subscription",
            bookingId: null,
            orderId,
            paymentId,
            signature,
            method,
            amount,
            currency: currency || "INR",
            status: "refunded",
            refundId: `wallet_refund_${paymentId}`,
          },
        ],
        { session }
      );

      const walletBalance = await creditRefundToWallet({
        userId,
        amount,
        note: "Refund for Pro subscription payment that could not be applied",
        paymentRecordId: payment._id,
        session,
      });

      result = {
        success: false,
        refundedToWallet: true,
        refundedAmount: amount,
        walletBalance,
        message: `${reason}. ₹${amount.toFixed(2)} has been added to your wallet.`,
      };
    });

    emitAppEvent("wallet:refunded", { userId, amount: result.refundedAmount, bookingId: null });
    return result;
  } finally {
    await session.endSession();
  }
}

// Turns a paid order into a Pro plan, or puts the money in the wallet when it can't.
async function activatePaidCheckout({
  checkoutId,
  userId,
  orderId,
  paymentId,
  signature,
  paymentDetails,
}) {
  const session = await mongoose.startSession();
  let orderVerified = false;
  let result;

  try {
    await session.withTransaction(async () => {
      await consumePaymentOrder({
        orderId,
        paymentId,
        signature,
        userId,
        purpose: "subscription",
        refId: checkoutId,
        session,
      });
      orderVerified = true;

      const checkout = await SubscriptionCheckout.findOne({
        _id: checkoutId,
        userId,
      }).session(session);

      // "failed" only means the payment window was closed. A UPI payment can still
      // go through after that, so it must count.
      if (!checkout || !["pending", "failed"].includes(checkout.status)) {
        throw createHttpError("Subscription checkout is not payable", 409);
      }

      await assertNoActiveSubscription(userId, session);

      const billing = getPlanBillingDetails(checkout.billingCycle);
      const subscription = await createSubscription(userId, "pro", {
        session,
        durationDays: billing.durationDays,
        metadata: {
          paymentMethod: paymentDetails.method || "razorpay",
          billingCycle: checkout.billingCycle,
          checkoutId: String(checkout._id),
        },
      });

      const payment = await Payment.create(
        [
          {
            paymentFor: "subscription",
            bookingId: null,
            subscriptionId: subscription._id,
            orderId,
            paymentId,
            signature,
            method: paymentDetails.method,
            amount: checkout.amount,
            currency: paymentDetails.currency || checkout.currency,
            status: "success",
          },
        ],
        { session }
      );

      checkout.status = "paid";
      checkout.paymentId = paymentId;
      checkout.subscriptionId = subscription._id;
      await checkout.save({ session });

      result = {
        subscriptionId: subscription._id,
        paymentId: payment[0]._id,
      };
    });
  } catch (error) {
    if (!orderVerified) {
      // The same payment may have been settled by another request a moment ago.
      const settled = await SubscriptionCheckout.findOne({
        _id: checkoutId,
        userId,
        status: "paid",
        paymentId,
      });
      if (!settled) throw error;

      return {
        success: true,
        membership: await syncMembership(userId),
        subscriptionId: settled.subscriptionId,
        alreadyPaid: true,
        paymentId,
      };
    }

    console.error("Subscription could not be activated after payment:", error);

    return refundSubscriptionPaymentToWallet({
      checkoutId,
      userId,
      orderId,
      paymentId,
      signature,
      method: paymentDetails.method,
      currency: paymentDetails.currency,
      reason:
        error.statusCode && error.statusCode < 500
          ? error.message
          : "Pro could not be activated",
    });
  } finally {
    await session.endSession();
  }

  return { success: true, membership: await syncMembership(userId), ...result };
}

const GATEWAY_TIMEOUT_MS = 6000;

// Asks Razorpay whether an unfinished checkout was paid after all, and if so applies
// the payment. Returns null when nothing was paid.
async function settleCheckoutFromGateway(checkout) {
  const orderId = checkout.razorpayOrderId;
  if (!orderId || !(await PaymentOrder.exists({ orderId, consumedAt: null }))) return null;

  let timer;
  const payments = await Promise.race([
    razorpay.orders.fetchPayments(orderId),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Razorpay did not answer in time")), GATEWAY_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));

  const paid = payments?.items?.find((item) => ["captured", "authorized"].includes(item.status));
  if (!paid) return null;

  return activatePaidCheckout({
    checkoutId: checkout._id,
    userId: checkout.userId,
    orderId,
    paymentId: paid.id,
    // Razorpay itself reported this payment, so there is no browser signature to check.
    signature: signPaymentOrder(orderId, paid.id),
    paymentDetails: paid,
  });
}

// Covers a payment finished after the tab or the payment window was closed.
// Never throws: the status page must load even when Razorpay is down.
async function settleRecentCheckouts(userId) {
  const now = Date.now();
  const oneHourAgo = new Date(now - 60 * 60 * 1000);
  const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
  let notice = null;

  try {
    const checkouts = await SubscriptionCheckout.find({
      userId,
      razorpayOrderId: { $exists: true },
      $or: [
        { status: "pending", createdAt: { $gt: oneDayAgo } },
        { status: "failed", createdAt: { $gt: oneHourAgo } },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(3);

    for (const checkout of checkouts) {
      const result = await settleCheckoutFromGateway(checkout);

      if (result?.success) {
        notice = { type: "activated", message: "Your payment went through. Pro is now active." };
      } else if (result?.refundedToWallet) {
        notice = { type: "refunded", message: result.message, walletBalance: result.walletBalance };
      } else if (checkout.status === "pending" && checkout.createdAt < oneHourAgo) {
        await SubscriptionCheckout.updateOne(
          { _id: checkout._id, status: "pending" },
          { $set: { status: "failed" } }
        );
      }
    }
  } catch (error) {
    console.error("Could not check recent subscription payments:", error?.message || error);
  }

  return notice;
}

export const verifySubscriptionCheckoutPayment = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const {
    checkoutId,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
  } = req.body || {};

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (
    !mongoose.isValidObjectId(checkoutId) ||
    !razorpay_order_id ||
    !razorpay_payment_id ||
    !razorpay_signature
  ) {
    return res.status(400).json({ message: "Missing payment details" });
  }

  const existingCheckout = await SubscriptionCheckout.findOne({ _id: checkoutId, userId });

  if (!existingCheckout) {
    return res.status(404).json({ message: "Subscription checkout not found" });
  }

  if (
    existingCheckout.status === "paid" &&
    existingCheckout.paymentId === razorpay_payment_id
  ) {
    const membership = await syncMembership(userId);
    return res.json({
      success: true,
      membership,
      subscriptionId: existingCheckout.subscriptionId,
      alreadyPaid: true,
      paymentId: existingCheckout.paymentId,
    });
  }

  // Only used for the payment method shown in history.
  let paymentDetails = {};
  try {
    paymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
  } catch (fetchError) {
    console.error("Failed to fetch Razorpay payment:", fetchError);
  }

  if (["failed", "refunded"].includes(paymentDetails.status)) {
    return res.status(400).json({ message: "This payment was not successful" });
  }

  const result = await activatePaidCheckout({
    checkoutId,
    userId,
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
    paymentDetails,
  });

  res.status(result.success ? 200 : 409).json(result);
});

export const paySubscriptionCheckoutWithWallet = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { checkoutId } = req.body || {};

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (!checkoutId) {
    return res.status(400).json({ message: "Missing checkout id" });
  }

  const session = await mongoose.startSession();

  try {
    let result;

    await session.withTransaction(async () => {
      const checkout = await SubscriptionCheckout.findOne({
        _id: checkoutId,
        userId,
      }).session(session);

      if (!checkout) {
        throw createHttpError("Subscription checkout not found", 404);
      }

      if (checkout.status === "paid") {
        result = {
          subscriptionId: checkout.subscriptionId,
          alreadyPaid: true,
          walletBalance: req.user.walletBalance,
        };
        return;
      }

      if (checkout.status !== "pending") {
        throw createHttpError("Subscription checkout is not payable", 400);
      }

      await assertNoActiveSubscription(userId, session);

      const user = await User.findById(userId).session(session);
      if (!user) {
        throw createHttpError("User not found", 404);
      }

      const amount = Number((checkout.amount || 0).toFixed(2));
      const balanceBefore = Number((user.walletBalance || 0).toFixed(2));

      if (balanceBefore < amount) {
        throw createHttpError("Insufficient wallet balance", 400);
      }

      const balanceAfter = Number((balanceBefore - amount).toFixed(2));
      const updatedUser = await User.findOneAndUpdate(
        { _id: userId, walletBalance: { $gte: amount } },
        { $inc: { walletBalance: -amount } },
        { new: true, session }
      );

      if (!updatedUser) {
        throw createHttpError("Unable to deduct wallet balance", 409);
      }

      const billing = getPlanBillingDetails(checkout.billingCycle);
      const subscription = await createSubscription(userId, "pro", {
        session,
        durationDays: billing.durationDays,
        metadata: {
          paymentMethod: "wallet",
          billingCycle: checkout.billingCycle,
          checkoutId: String(checkout._id),
        },
      });
      const paymentId = `sub_wallet_${checkout._id}_${Date.now()}`;

      const payment = await Payment.create(
        [
          {
            paymentFor: "subscription",
            bookingId: null,
            subscriptionId: subscription._id,
            orderId: `wallet_order_${checkout._id}`,
            paymentId,
            signature: "wallet",
            method: "wallet",
            amount,
            currency: checkout.currency,
            status: "success",
          },
        ],
        { session }
      );

      await WalletTransaction.create(
        [
          {
            user: userId,
            type: "debit",
            source: "subscription",
            amount,
            balanceBefore,
            balanceAfter,
            status: "success",
            note: `Pro subscription payment (${subscription._id})`,
            payment: payment[0]._id,
          },
        ],
        { session }
      );

      checkout.status = "paid";
      checkout.paymentId = paymentId;
      checkout.subscriptionId = subscription._id;
      await checkout.save({ session });

      result = {
        subscriptionId: subscription._id,
        paymentId: payment[0]._id,
        walletBalance: Number(updatedUser.walletBalance.toFixed(2)),
      };
    });

    const membership = await syncMembership(userId);

    res.json({
      success: true,
      membership,
      ...result,
    });
  } finally {
    await session.endSession();
  }
});

export const markSubscriptionCheckoutFailed = asyncHandler(async (req, res) => {
  const userId = getUserId(req);
  const { checkoutId } = req.body || {};

  if (!userId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (!checkoutId) {
    return res.status(400).json({ message: "Missing checkout id" });
  }

  if (!mongoose.isValidObjectId(checkoutId)) {
    return res.status(400).json({ message: "Invalid checkout id" });
  }

  const checkout = await SubscriptionCheckout.findOne({ _id: checkoutId, userId });

  if (!checkout) {
    return res.status(404).json({ message: "Subscription checkout not found" });
  }

  if (checkout.status === "paid") {
    return res.json({ success: true, paid: true });
  }

  // The window can be closed after a UPI payment was already made, so ask first.
  let settled;
  try {
    settled = await settleCheckoutFromGateway(checkout);
  } catch (error) {
    console.error("Could not check the subscription payment:", error?.message || error);
    // Left pending, so the subscription page checks it again.
    return res.json({ success: true, paid: false, unconfirmed: true });
  }

  if (settled) {
    return res.json({
      success: true,
      paid: settled.success,
      refundedToWallet: Boolean(settled.refundedToWallet),
      walletBalance: settled.walletBalance,
      message: settled.message,
    });
  }

  await SubscriptionCheckout.updateOne(
    { _id: checkoutId, userId, status: "pending" },
    { $set: { status: "failed" } }
  );

  res.json({ success: true, paid: false });
});

export const handleRazorpaySubscriptionWebhook = asyncHandler(async (req, res) => {
  const payload = verifyRazorpayWebhook(req);
  const event = payload?.event;
  const subscriptionEntity = resolveWebhookSubscriptionEntity(payload);
  const userId = resolveWebhookUserId(payload);
  const externalSubscriptionId = subscriptionEntity?.id;

  if (!event) {
    return res.status(400).json({ message: "Webhook event is required" });
  }

  if (["subscription.activated", "subscription.charged"].includes(event)) {
    if (!userId) {
      return res.status(202).json({ message: "Webhook accepted without user mapping" });
    }

    if (externalSubscriptionId) {
      const existingSubscription = await Subscription.findOne({
        externalSubscriptionId,
      });

      if (existingSubscription) {
        await syncMembership(existingSubscription.userId);
        return res.json({
          received: true,
          subscriptionId: existingSubscription._id,
          duplicate: true,
        });
      }
    }

    const subscription = await createSubscription(userId, "pro", {
      externalSubscriptionId,
      metadata: {
        razorpayEvent: event,
        razorpayStatus: subscriptionEntity?.status,
      },
    });

    return res.json({ received: true, subscriptionId: subscription._id });
  }

  if (["subscription.cancelled", "subscription.completed"].includes(event)) {
    let subscription = null;

    if (externalSubscriptionId) {
      subscription = await Subscription.findOneAndUpdate(
        { externalSubscriptionId },
        {
          $set: {
            status: "cancelled",
            "metadata.razorpayEvent": event,
            "metadata.cancelledAt": new Date(),
          },
        },
        { new: true }
      );
    }

    if (!subscription && userId) {
      subscription = await cancelSubscription(userId, {
        reason: `razorpay_${event}`,
        metadata: { razorpayEvent: event },
      });
    }

    if (subscription) {
      await syncMembership(subscription.userId);
    }

    return res.json({ received: true });
  }

  if (event === "subscription.expired") {
    let subscription = null;

    if (externalSubscriptionId) {
      subscription = await Subscription.findOneAndUpdate(
        { externalSubscriptionId },
        {
          $set: {
            status: "expired",
            "metadata.razorpayEvent": event,
            "metadata.expiredAt": new Date(),
          },
        },
        { new: true }
      );
    }

    if (subscription) {
      await syncMembership(subscription.userId);
    }

    return res.json({ received: true });
  }

  if (["subscription.pending", "subscription.halted"].includes(event)) {
    if (externalSubscriptionId) {
      await markSubscriptionPastDueByExternalId(externalSubscriptionId, {
        razorpayEvent: event,
      });
    }

    return res.json({ received: true });
  }

  return res.json({ received: true, ignored: true });
});
