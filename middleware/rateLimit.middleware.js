/**
 * Small fixed-window rate limiter.
 *
 * State is per-process and in memory: behind several instances each one keeps
 * its own count. Keys use req.ip, which follows the app's "trust proxy" setting
 * and, unlike the raw X-Forwarded-For header, cannot be chosen by the caller.
 */
export default function rateLimit({ windowMs, max, keyBy = (req) => req.ip }) {
  const buckets = new Map();
  let nextSweep = 0;

  return (req, res, next) => {
    const now = Date.now();

    if (now >= nextSweep) {
      for (const [key, bucket] of buckets) {
        if (now >= bucket.resetAt) buckets.delete(key);
      }
      nextSweep = now + windowMs;
    }

    const key = keyBy(req);
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    if (bucket.count > max) {
      res.set("Retry-After", String(Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).json({
        message: "Too many requests. Please wait a few minutes and try again.",
      });
    }

    return next();
  };
}

const MINUTE = 60 * 1000;

const emailOf = (req) => String(req.body?.email || "").trim().toLowerCase();

/** Password guessing against one account from one caller. */
export const loginAccountLimiter = rateLimit({
  windowMs: 15 * MINUTE,
  max: 10,
  keyBy: (req) => `${req.ip}|${emailOf(req)}`,
});

/** One caller trying many accounts. */
export const loginIpLimiter = rateLimit({ windowMs: 15 * MINUTE, max: 100 });

export const registerLimiter = rateLimit({ windowMs: 60 * MINUTE, max: 10 });

/** Public AI endpoints, each of which costs a model call. */
export const aiLimiter = rateLimit({ windowMs: MINUTE, max: 20 });

/** Reset emails: caps mail to one inbox and requests from one caller. */
export const forgotPasswordEmailLimiter = rateLimit({
  windowMs: 15 * MINUTE,
  max: 3,
  keyBy: emailOf,
});
export const forgotPasswordIpLimiter = rateLimit({ windowMs: 15 * MINUTE, max: 10 });
export const resetPasswordLimiter = rateLimit({ windowMs: 15 * MINUTE, max: 10 });
