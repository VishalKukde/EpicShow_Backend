import asyncHandler from "../../../utils/asyncHandler.js";
import User from "../../user/model/User.js";
import {
  ensureReferralCode,
  getReferralRewardAmount,
  settleReferrals,
} from "../service/referral.service.js";

// GET /referrals/me - own code, counts and earnings. No details of invited people.
export const getMyReferrals = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const code = await ensureReferralCode(userId);

  // Do not make either side wait for the next job run.
  await settleReferrals({ $or: [{ _id: userId }, { referredBy: userId }] });

  const groups = await User.aggregate([
    { $match: { referredBy: userId } },
    {
      $group: {
        _id: "$referralRewardStatus",
        count: { $sum: 1 },
        amount: { $sum: "$referralRewardAmount" },
      },
    },
  ]);
  const byStatus = Object.fromEntries(groups.map((group) => [group._id, group]));

  res.json({
    code,
    rewardAmount: getReferralRewardAmount(),
    invited: groups.reduce((total, group) => total + group.count, 0),
    rewarded: byStatus.rewarded?.count || 0,
    pending: byStatus.pending?.count || 0,
    awaiting: byStatus.awaiting?.count || 0,
    earnings: Number((byStatus.rewarded?.amount || 0).toFixed(2)),
  });
});
