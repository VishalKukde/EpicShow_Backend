import express from "express";
const router = express.Router();
import {
  register,
  login,
  refresh,
  logout,
  changePassword,
  getSessions,
  revokeSession,
  revokeOtherSessions,
} from "../controller/auth.controller.js";
import requireAccessToken from "../../../middleware/requireAccessToken.middleware.js";
import {
  activateAdminTotp,
  adminLogin,
  disableAdminTotp,
  getAdminTotpStatus,
  startAdminTotpSetup,
} from "../controller/admin-auth.controller.js";
import { adminAuthThrottle } from "../middleware/adminThrottle.middleware.js";
import {
  loginAccountLimiter,
  loginIpLimiter,
  registerLimiter,
  forgotPasswordEmailLimiter,
  forgotPasswordIpLimiter,
  resetPasswordLimiter,
} from "../../../middleware/rateLimit.middleware.js";
import { forgotPassword, resetPassword } from "../controller/password-reset.controller.js";
import { listPasskeys, loginOptions, loginVerify, registerOptions, registerVerify, removePasskey } from "../controller/passkey.controller.js";

// Fingerprint / face sign-in.
router.post("/passkeys/login/options", loginIpLimiter, loginOptions);
router.post("/passkeys/login", loginIpLimiter, loginVerify);
router.get("/passkeys", requireAccessToken, listPasskeys);
router.post("/passkeys/register/options", requireAccessToken, loginIpLimiter, registerOptions);
router.post("/passkeys/register", requireAccessToken, registerVerify);
router.delete("/passkeys/:id", requireAccessToken, removePasskey);

router.post("/register", registerLimiter, register);
router.post("/login", loginIpLimiter, loginAccountLimiter, login);
router.post("/forgot-password", forgotPasswordIpLimiter, forgotPasswordEmailLimiter, forgotPassword);
router.post("/reset-password", resetPasswordLimiter, resetPassword);

// Admin sign-in: email + password + authenticator code, all required.
router.post("/admin/login", loginIpLimiter, adminAuthThrottle, adminLogin);
router.post("/admin/totp/setup", loginIpLimiter, adminAuthThrottle, startAdminTotpSetup);
router.post("/admin/totp/activate", loginIpLimiter, adminAuthThrottle, activateAdminTotp);

// Managed from the admin's own security page, so these need a live session.
router.get("/admin/totp/status", requireAccessToken, getAdminTotpStatus);
router.post("/admin/totp/disable", requireAccessToken, adminAuthThrottle, disableAdminTotp);
router.post("/refresh", refresh);
router.post("/logout", logout);
router.put(
  "/change-password",
  requireAccessToken,
  changePassword
);

// Multi-device session management routes
router.get("/sessions", requireAccessToken, getSessions);
router.delete("/sessions/other", requireAccessToken, revokeOtherSessions);
router.delete("/sessions/:sessionId", requireAccessToken, revokeSession);

export default router;
