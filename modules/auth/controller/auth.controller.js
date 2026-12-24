import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import dotenv from "dotenv";
import { generateAccessToken, generateRefreshToken } from "../../../utils/generateToken.js";
import asyncHandler from "../../../utils/asyncHandler.js";
import { sendPasswordChangedEmail } from "../../../utils/email.js";
import { parseUserAgent, getClientIp } from "../../../utils/parseUserAgent.js";
import User from "../../user/model/User.js";
import UserSession from "../../user/model/UserSession.js";
import Passkey from "../model/Passkey.js";
import { isRegistrationEnabled } from "../../platform/service/platform.service.js";
import { resolveReferral } from "../../referral/service/referral.service.js";

dotenv.config();
const isProd = process.env.NODE_ENV === "production";
const accessMaxAge = 15 * 60 * 1000; // 15 minutes

const isHttpsRequest = (req) =>
    req.secure || req.headers["x-forwarded-proto"] === "https";

/** Native app clients send "X-Client: mobile". Only then are refresh tokens exchanged in JSON bodies. */
export const isMobileClient = (req) =>
    String(req.get?.("x-client") || req.headers?.["x-client"] || "").trim().toLowerCase() === "mobile";

const cookieOptions = (req, maxAge) => {
    const isHttps = isHttpsRequest(req);

    return {
        httpOnly: true,
        secure: isHttps,
        sameSite: isProd && isHttps ? "none" : "lax",
        path: "/",
        ...(maxAge ? { maxAge } : {}),
    };
};

export const register = asyncHandler(async (req, res) => {
    // Admins can close sign-ups from Portal Settings without a deploy.
    if (!(await isRegistrationEnabled())) {
        return res.status(403).json({
            message: "New registrations are temporarily closed. Please try again later.",
        });
    }

    // Only these fields come from the sign-up form. Passing req.body through
    // would let a caller set role, walletBalance, rewardPoints or membership.
    const { name, email, password, referralCode } = req.body || {};
    if ([name, email, password].some((value) => typeof value !== "string" || !value.trim())) {
        return res.status(400).json({ message: "Name, email and password are required" });
    }

    try {
        const referral = await resolveReferral(referralCode, email);
        await User.create({ name, email, password, ...referral });
    } catch (error) {
        if (error.code !== 11000) throw error;
        return res.status(409).json({ message: "An account with this email already exists." });
    }
    res.status(201).json({
        message: "User registered successfully. Please login.",
    });
});

export const login = asyncHandler(async (req, res) => {
    const { email, password, rememberMe } = req.body || {};

    // Strings only: an object here would be read as a query operator.
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
        return res.status(401).json({ message: "Invalid credentials" });
    }

    const user = await User.findOne({ email }).select("+password");

    if (!user) {
        return res.status(401).json({ message: "Invalid credentials" });
    }

    const isMatch = await user.comparePassword(password);

    if (!isMatch) {
        return res.status(401).json({ message: "Invalid credentials" });
    }

    if (user.status === "Suspended" || user.status === "Deactivated") {
        return res.status(403).json({ message: "Your account is suspended" });
    }

    // Admins need the second factor, so a password alone never signs them in.
    // An admin without an authenticator enrols from the admin sign-in page.
    if (user.role === "admin") {
        return res.status(403).json({
            message: "Admin accounts must sign in from the Admin tab with an authenticator code.",
            code: "ADMIN_2FA_REQUIRED",
        });
    }

    await startSession(req, res, user, Boolean(rememberMe));
});

/** Signs this device in: a new session, its two cookies and the user's details. Shared with passkey sign-in. */
export const startSession = async (req, res, user, remember) => {
    const sessionId = crypto.randomUUID();
    const refreshExpiresIn = remember ? "7d" : "1d";
    const refreshMaxAge = remember ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;

    const accessToken = generateAccessToken(user, "15m", sessionId);
    const refreshToken = generateRefreshToken(user, refreshExpiresIn, sessionId);

    const { device, browser, os, deviceType } = parseUserAgent(req.headers["user-agent"]);
    const ipAddress = getClientIp(req);

    // Store multi-device active session without invalidating existing sessions
    await UserSession.create({
        userId: user._id,
        sessionId,
        refreshToken,
        device,
        browser,
        os,
        deviceType,
        ipAddress,
        location: "Active Location",
        userAgent: req.headers["user-agent"] || "",
        status: "active",
        lastActiveAt: new Date(),
        expiresAt: new Date(Date.now() + refreshMaxAge),
    });

    // Keep user.lastLogin updated for backward compatibility
    user.lastLogin = new Date();
    await user.save({ validateBeforeSave: false });

    res.cookie("accessToken", accessToken, cookieOptions(req, accessMaxAge));
    res.cookie("refreshToken", refreshToken, cookieOptions(req, refreshMaxAge));

    res.json({
        accessToken,
        ...(isMobileClient(req) ? { refreshToken } : {}),
        sessionId,
        user: {
            id: user._id,
            name: user.name,
            email: user.email,
            avatar: user.avatar,
            phone: user.phone,
            status: user.status || "Active",
            lastLogin: user.lastLogin,
            role: user.role,
            membership: user.membership,
            walletBalance: user.walletBalance,
            preferences: user.preferences,
            rewardPoints: user.rewardPoints,
        },
    });
};

const publicUser = (user) => ({
    id: user._id,
    name: user.name,
    email: user.email,
    avatar: user.avatar,
    phone: user.phone,
    status: user.status || "Active",
    lastLogin: user.lastLogin,
    role: user.role,
    membership: user.membership,
    walletBalance: user.walletBalance,
    preferences: user.preferences,
    rewardPoints: user.rewardPoints,
});

export const refresh = asyncHandler(async (req, res) => {
    // A native app has no cookie jar it can rely on, so it sends the token in the body.
    // Body tokens are honoured only for X-Client: mobile, and are rotated on every use.
    const bodyToken = req.body?.refreshToken;
    const useBody = isMobileClient(req) && typeof bodyToken === "string" && bodyToken.length > 0;
    const refreshToken = useBody ? bodyToken : req.cookies.refreshToken;

    if (!refreshToken) {
        return res.status(401).json({ message: "No refresh token" });
    }

    try {
        const decoded = jwt.verify(
            refreshToken,
            process.env.JWT_REFRESH_SECRET
        );

        const user = await User.findById(decoded.id);

        if (!user) {
            return res.status(403).json({ message: "Invalid refresh token" });
        }

        if (user.status === "Suspended" || user.status === "Deactivated") {
            return res.status(403).json({ message: "Your account is suspended" });
        }

        const tokenVersion = Number(decoded?.tokenVersion ?? 0);
        if (tokenVersion !== Number(user.tokenVersion ?? 0)) {
            return res.status(403).json({ message: "Refresh token expired. Please login again." });
        }

        if (useBody) {
            // Mobile: the presented token must be the session's CURRENT token, so a token
            // that was already rotated (replayed or stolen) is rejected. The swap is atomic.
            const lifetimeSec = Math.max(Number(decoded.exp) - Number(decoded.iat), 60);
            const rotated = generateRefreshToken(user, lifetimeSec, decoded.sessionId || null);
            const session = await UserSession.findOneAndUpdate(
                { userId: user._id, status: "active", refreshToken },
                {
                    $set: {
                        refreshToken: rotated,
                        lastActiveAt: new Date(),
                        expiresAt: new Date(Date.now() + lifetimeSec * 1000),
                    },
                },
                { new: true }
            );

            if (!session) {
                return res.status(401).json({ message: "Session revoked or expired" });
            }

            return res.json({
                accessToken: generateAccessToken(user, "15m", session.sessionId),
                refreshToken: rotated,
                sessionId: session.sessionId,
                user: publicUser(user),
            });
        }

        // Verify session is active
        const session = await UserSession.findOne({
            $or: [
                { refreshToken },
                ...(decoded.sessionId ? [{ sessionId: decoded.sessionId }] : []),
            ],
            userId: user._id,
            status: "active",
        });

        if (!session) {
            res.clearCookie("accessToken", cookieOptions(req));
            res.clearCookie("refreshToken", cookieOptions(req));
            return res.status(401).json({ message: "Session revoked or expired" });
        }

        session.lastActiveAt = new Date();
        await session.save();

        const newAccessToken = generateAccessToken(user, "15m", session.sessionId);

        res.cookie("accessToken", newAccessToken, cookieOptions(req, accessMaxAge));

        res.json({
            accessToken: newAccessToken,
            sessionId: session.sessionId,
            user: publicUser(user),
        });
    } catch {
        return res.status(403).json({ message: "Invalid refresh token" });
    }
});

export const logout = asyncHandler(async (req, res) => {
    const bodyToken = req.body?.refreshToken;
    const refreshToken =
        isMobileClient(req) && typeof bodyToken === "string" && bodyToken
            ? bodyToken
            : req.cookies.refreshToken;
    const sessionId = req.sessionId;

    if (refreshToken || sessionId) {
        const query = [];
        if (refreshToken) query.push({ refreshToken });
        if (sessionId) query.push({ sessionId });

        await UserSession.updateOne(
            { $or: query },
            { status: "revoked" }
        );
    }

    res.clearCookie("accessToken", cookieOptions(req));
    res.clearCookie("refreshToken", cookieOptions(req));
    res.json({ message: "Logged out" });
});

export const changePassword = asyncHandler(async (req, res) => {
    const userId = req.user?.id || req.user?._id;
    if (!userId) {
        return res.status(401).json({ message: "Unauthorized" });
    }

    const { currentPassword, newPassword, confirmPassword } = req.body || {};

    if (!currentPassword || !newPassword || !confirmPassword) {
        return res.status(400).json({ message: "All fields are required" });
    }

    if (newPassword !== confirmPassword) {
        return res.status(400).json({ message: "New password and confirm password must match" });
    }

    const user = await User.findById(userId).select("+password");
    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    const isCurrentPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isCurrentPasswordValid) {
        return res.status(401).json({ message: "Current password is incorrect" });
    }

    const sameAsOld = await bcrypt.compare(newPassword, user.password);
    if (sameAsOld) {
        return res.status(400).json({ message: "New password must be different from current password" });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);
    await User.updateOne(
        { _id: user._id },
        {
            $set: {
                password: hashedPassword,
                refreshToken: null,
            },
            $inc: { tokenVersion: 1 },
            // A reset link requested earlier must not outlive this change.
            $unset: { passwordResetTokenHash: 1, passwordResetExpires: 1 },
        }
    );

    // A changed password also removes fingerprint sign-ins, so nobody keeps a way in.
    await Passkey.deleteMany({ userId: user._id });

    // Revoke all active sessions on password change
    await UserSession.updateMany(
        { userId: user._id, status: "active" },
        { status: "revoked" }
    );

    res.clearCookie("accessToken", cookieOptions(req));
    res.clearCookie("refreshToken", cookieOptions(req));

    sendPasswordChangedEmail({
        to: user.email,
        name: user.name,
        changedAt: new Date(),
    }).catch((error) => {
        console.error("Password changed email failed:", error?.message || error);
    });

    return res.status(200).json({
        message: "Password changed successfully. Please login again.",
    });
});

// GET /auth/sessions - Get all active sessions for current user
export const getSessions = asyncHandler(async (req, res) => {
    const userId = req.user?._id || req.user?.id;
    const currentRefreshToken = req.cookies.refreshToken;
    const currentSessionId = req.sessionId;

    const sessions = await UserSession.find({
        userId,
        status: "active",
    }).sort({ lastActiveAt: -1 });

    const formatted = sessions.map((s) => {
        const isCurrent = Boolean(
            (currentSessionId && s.sessionId === currentSessionId) ||
            (currentRefreshToken && s.refreshToken === currentRefreshToken)
        );

        return {
            id: s._id,
            sessionId: s.sessionId,
            device: s.device,
            browser: s.browser,
            os: s.os,
            deviceType: s.deviceType,
            ipAddress: s.ipAddress,
            location: s.location || "Active Location",
            lastActiveAt: s.lastActiveAt,
            createdAt: s.createdAt,
            isCurrent,
        };
    });

    res.json({ sessions: formatted });
});

// DELETE /auth/sessions/:sessionId - Revoke a specific session
export const revokeSession = asyncHandler(async (req, res) => {
    const userId = req.user?._id || req.user?.id;
    const { sessionId } = req.params;
    const currentRefreshToken = req.cookies.refreshToken;
    const currentSessionId = req.sessionId;

    const session = await UserSession.findOne({
        $or: [{ sessionId }, { _id: sessionId.match(/^[0-9a-fA-F]{24}$/) ? sessionId : null }].filter(Boolean),
        userId,
    });

    if (!session) {
        return res.status(404).json({ message: "Session not found" });
    }

    session.status = "revoked";
    await session.save();

    const isCurrent = Boolean(
        (currentSessionId && session.sessionId === currentSessionId) ||
        (currentRefreshToken && session.refreshToken === currentRefreshToken)
    );

    if (isCurrent) {
        res.clearCookie("accessToken", cookieOptions(req));
        res.clearCookie("refreshToken", cookieOptions(req));
    }

    res.json({ message: "Session revoked successfully", isCurrent });
});

// DELETE /auth/sessions/other - Logout/Revoke all other devices
export const revokeOtherSessions = asyncHandler(async (req, res) => {
    const userId = req.user?._id || req.user?.id;
    const currentRefreshToken = req.cookies.refreshToken;
    const currentSessionId = req.sessionId;

    const currentSession = await UserSession.findOne({
        $or: [
            ...(currentSessionId ? [{ sessionId: currentSessionId }] : []),
            ...(currentRefreshToken ? [{ refreshToken: currentRefreshToken }] : []),
        ],
        userId,
        status: "active",
    });

    const excludeQuery = currentSession
        ? { _id: { $ne: currentSession._id } }
        : {};

    await UserSession.updateMany(
        { userId, status: "active", ...excludeQuery },
        { status: "revoked" }
    );

    res.json({ message: "All other sessions logged out successfully" });
});
