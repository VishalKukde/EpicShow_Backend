import crypto from "crypto";
import PaymentOrder from "../models/PaymentOrder.js";

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode, status: statusCode });

/**
 * Remember what a Razorpay order was created to pay for.
 * Call right after razorpay.orders.create().
 */
export const recordPaymentOrder = ({ orderId, userId, purpose, refId = null, amountPaise }) =>
  PaymentOrder.create({
    orderId,
    userId: String(userId),
    purpose,
    refId: refId == null ? null : String(refId),
    amountPaise,
  });

/** The signature Razorpay gives for a successful payment on an order. */
export const signPaymentOrder = (orderId, paymentId) =>
  crypto
    .createHmac("sha256", process.env.RAZORPAY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

/**
 * Check a Razorpay checkout response against the recorded order and use it up.
 * Each order can be consumed exactly once. Pass the transaction `session` so that
 * a failed booking releases the order again.
 * Returns the PaymentOrder ({ amountPaise, ... }).
 */
export const consumePaymentOrder = async ({
  orderId,
  paymentId,
  signature,
  userId,
  purpose,
  refId = null,
  session = null,
}) => {
  if (!orderId || !paymentId || !signature) throw fail("Missing payment details");

  const expected = signPaymentOrder(orderId, paymentId);

  const given = Buffer.from(String(signature));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, Buffer.from(expected))) {
    throw fail("Invalid payment signature");
  }

  const filter = {
    orderId: String(orderId),
    userId: String(userId),
    purpose,
    consumedAt: null,
  };
  if (refId != null) filter.refId = String(refId);

  const order = await PaymentOrder.findOneAndUpdate(
    filter,
    { $set: { consumedAt: new Date(), paymentId: String(paymentId) } },
    { new: true, session }
  );

  if (!order) throw fail("This payment does not match the order or has already been used", 409);
  return order;
};
