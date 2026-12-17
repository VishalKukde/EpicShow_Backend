import User from "../../user/model/User.js";
import { WalletTransaction } from "../model/WalletTransaction.js";

/**
 * Every refund goes to the user's wallet. Call inside a transaction.
 * Returns the new wallet balance. The wallet top-up cap does not apply.
 */
export const creditRefundToWallet = async ({
  userId,
  amount,
  note,
  bookingId = null,
  paymentRecordId = null,
  source = "refund",
  session,
}) => {
  const value = Number(Number(amount || 0).toFixed(2));

  const user = await User.findByIdAndUpdate(
    userId,
    { $inc: { walletBalance: value } },
    { new: true, session }
  ).select("walletBalance");

  if (!user) {
    throw Object.assign(new Error("User not found"), { statusCode: 404 });
  }

  const balanceAfter = Number(user.walletBalance.toFixed(2));

  // WalletTransaction amounts start at 1.
  if (value >= 1) {
    await WalletTransaction.create(
      [
        {
          user: userId,
          type: "credit",
          source,
          amount: value,
          balanceBefore: Number((balanceAfter - value).toFixed(2)),
          balanceAfter,
          status: "success",
          note,
          booking: bookingId,
          payment: paymentRecordId,
        },
      ],
      { session }
    );
  }

  return balanceAfter;
};
