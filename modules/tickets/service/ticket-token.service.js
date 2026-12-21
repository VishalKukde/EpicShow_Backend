// Signed tokens carried inside ticket QR codes.
import crypto from "node:crypto";

const VERSION = "v1";
const TOKEN_PATTERN = /^v1\.([bsp])\.([a-f\d]{24})\.([A-Za-z0-9_-]{43})$/;

// A key of its own, so a ticket signature can never stand in for a login token.
// Set TICKET_QR_SECRET to rotate it apart from the login secret.
const signingKey = () => {
  const secret = process.env.TICKET_QR_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("No server secret is configured for ticket QR codes");
  }
  return crypto.createHmac("sha256", secret).update("epicshow:ticket-qr:v1").digest();
};

const sign = (payload) =>
  crypto.createHmac("sha256", signingKey()).update(payload).digest("base64url");

/** kind: "b" (movie, event, gaming), "s" (sport), "p" (a seat pass, carrying the pass id). */
export const createTicketToken = (kind, bookingId) => {
  const payload = `${VERSION}.${kind}.${String(bookingId)}`;
  return `${payload}.${sign(payload)}`;
};

/** Returns { kind, bookingId } for a genuine token, otherwise null. */
export const readTicketToken = (token) => {
  const match = String(token || "").match(TOKEN_PATTERN);
  if (!match) return null;

  const [, kind, bookingId, signature] = match;
  const expected = Buffer.from(sign(`${VERSION}.${kind}.${bookingId}`));
  const received = Buffer.from(signature);

  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return null;
  }

  return { kind, bookingId };
};
