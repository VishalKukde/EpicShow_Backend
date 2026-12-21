import crypto from "crypto";
import asyncHandler from "../../../utils/asyncHandler.js";
import { escapeHtml, sendEmail, sendPasswordChangedEmail } from "../../../utils/email.js";
import User from "../../user/model/User.js";
import Passkey from "../model/Passkey.js";
import UserSession from "../../user/model/UserSession.js";

/**
 * Forgot / reset password.
 *
 * Admin accounts are left out on purpose: an admin without an enrolled
 * authenticator can enrol one with the password alone, so a mailed link would
 * let whoever reads that mailbox get past the second factor.
 */

const TOKEN_TTL_MINUTES = 30;
const REQUEST_MESSAGE =
    "If an account matches that email, we'll email it a link to reset the password.";
const INVALID_LINK = "This reset link is invalid or has expired. Please request a new one.";

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

const resettable = {
    role: { $ne: "admin" },
    status: { $nin: ["Suspended", "Deactivated"] },
};

async function issueResetLink(email) {
    const token = crypto.randomBytes(32).toString("hex");

    // A newer request replaces the older token.
    const user = await User.findOneAndUpdate(
        { email, ...resettable },
        {
            $set: {
                passwordResetTokenHash: hashToken(token),
                passwordResetExpires: new Date(Date.now() + TOKEN_TTL_MINUTES * 60 * 1000),
            },
        },
        { returnDocument: "after" }
    ).select("name email");

    if (!user) return;

    const base = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
    const link = `${base}/reset-password?token=${token}`;

    await sendEmail({
        to: user.email,
        subject: "Reset your Epic Show password",
        html: `
  <div style="max-width:600px;margin:0 auto;padding:24px;font-family:Segoe UI,Roboto,Arial,sans-serif;color:#374151;line-height:1.6;">
    <h2 style="color:#111827;">Reset your password</h2>
    <p>Hello <strong>${escapeHtml(user.name)}</strong>,</p>
    <p>We received a request to reset the password of your Epic Show account.</p>
    <p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 22px;border-radius:10px;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:600;">Choose a new password</a></p>
    <p>The link works once and expires in ${TOKEN_TTL_MINUTES} minutes. If you did not ask for it, you can ignore this email.</p>
  </div>`,
    });
}

// POST /auth/forgot-password
export const forgotPassword = asyncHandler(async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!email) {
        return res.status(400).json({ message: "Email is required" });
    }

    // Answer before looking anything up, so neither the body nor the timing
    // tells whether the account exists.
    res.json({ message: REQUEST_MESSAGE });

    issueResetLink(email).catch((error) => {
        console.error("Password reset request failed:", error?.message || error);
    });
});

// POST /auth/reset-password
export const resetPassword = asyncHandler(async (req, res) => {
    const { token, password, confirmPassword } = req.body || {};

    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
        return res.status(400).json({ message: INVALID_LINK });
    }
    if (typeof password !== "string" || password.length < 6) {
        return res.status(400).json({ message: "Password must be at least 6 characters." });
    }
    if (password !== confirmPassword) {
        return res.status(400).json({ message: "Passwords do not match." });
    }

    // Clearing the token in the same step that matches it makes it single-use.
    const user = await User.findOneAndUpdate(
        {
            passwordResetTokenHash: hashToken(token),
            passwordResetExpires: { $gt: new Date() },
            ...resettable,
        },
        { $unset: { passwordResetTokenHash: 1, passwordResetExpires: 1 } },
        { returnDocument: "after" }
    );

    if (!user) {
        return res.status(400).json({ message: INVALID_LINK });
    }

    user.password = password; // hashed by the model's pre-save hook
    user.refreshToken = null;
    user.$inc("tokenVersion", 1);
    await user.save({ validateBeforeSave: false });

    await Passkey.deleteMany({ userId: user._id });
    await UserSession.updateMany({ userId: user._id, status: "active" }, { status: "revoked" });

    sendPasswordChangedEmail({ to: user.email, name: user.name, changedAt: new Date() }).catch((error) => {
        console.error("Password changed email failed:", error?.message || error);
    });

    return res.json({ message: "Password reset. Please sign in with your new password." });
});
