import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { normalizeIndianMobile, phoneDigits } from '../utils/phone.js';

/**
 * Request limits. In memory, which is right for one server process; with
 * several processes each would count separately.
 *
 * Clients are told when they can retry, in the API's own shape:
 *   429 { code: 'too_many_requests', message, retryAfterSeconds }
 * (app-facing limits send `detail` instead of `message`; see `forApp`).
 *
 * RATE_LIMIT_MULTIPLIER scales every limit (default 1). Tests raise it
 * because all their requests come from one address. Never lower it to 0.
 */
const scale = () => {
  const m = Number(process.env.RATE_LIMIT_MULTIPLIER);
  return Number.isFinite(m) && m >= 1 ? m : 1;
};

// The client's address, with IPv6 grouped by /56 so one machine can't rotate
// through its own range. Behind nginx this needs `trust proxy` (see index.js).
const byIp = (req) => ipKeyGenerator(req.ip || '');

const minutesText = (seconds) => {
  const m = Math.max(1, Math.ceil(seconds / 60));
  return `${m} minute${m === 1 ? '' : 's'}`;
};

/**
 * `forApp`: the mobile app shows a JSON `message` as-is (English) but has its
 * own translated text for a 429 without one, so app-facing limits send the
 * sentence as `detail` instead of `message`.
 */
const limiter = ({ name, windowMinutes, max, key, message, failuresOnly = false, forApp = false }) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: () => max * scale(),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Only failed attempts count (status >= 400), so normal use never trips it.
    skipSuccessfulRequests: failuresOnly,
    keyGenerator: (req) => `${name}:${key(req)}`,
    handler: (req, res) => {
      const resetAt = req.rateLimit?.resetTime?.getTime?.() ?? Date.now() + windowMinutes * 60 * 1000;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      const text = `${message} Try again in ${minutesText(retryAfterSeconds)}.`;
      res.status(429).json({
        code: 'too_many_requests',
        ...(forApp ? { detail: text } : { message: text }),
        retryAfterSeconds,
      });
    },
  });

/** OTP send and verify: per address. */
export const otpIpLimiter = limiter({
  name: 'otp-ip', windowMinutes: 10, max: 20, key: byIp, forApp: true,
  message: 'Too many OTP requests from this network.',
});

/** OTP send: per phone number, so one number can't be flooded with SMS. */
export const otpPhoneLimiter = limiter({
  name: 'otp-phone', windowMinutes: 15, max: 5, forApp: true,
  // The normalised number, so "+91 …", "0…" and spaced forms share one count.
  key: (req) => normalizeIndianMobile(req.body?.phone) || phoneDigits(req.body?.phone) || byIp(req),
  message: 'Too many OTPs sent to this number.',
});

/** Sign-up: per address. */
export const registerLimiter = limiter({
  name: 'register', windowMinutes: 60, max: 10, key: byIp, forApp: true,
  message: 'Too many sign-ups from this network.',
});

/**
 * Admin sign-in. Throttled, never a hard lock: only failed attempts count,
 * and the tight limit is per address *and* email, so someone who knows an
 * admin's email can't lock that admin out from elsewhere.
 */
export const adminLoginLimiter = limiter({
  name: 'admin-login', windowMinutes: 15, max: 5, failuresOnly: true,
  key: (req) => `${byIp(req)}|${String(req.body?.email || '').trim().toLowerCase()}`,
  message: 'Too many failed sign-in attempts.',
});

/** Admin sign-in: failures per address across all emails (stops guessing many accounts). */
export const adminLoginIpLimiter = limiter({
  name: 'admin-login-ip', windowMinutes: 15, max: 30, failuresOnly: true, key: byIp,
  message: 'Too many failed sign-in attempts from this network.',
});

/** Payment orders: per signed-in user (mount after authenticate). */
export const orderLimiter = limiter({
  name: 'order', windowMinutes: 10, max: 20, forApp: true,
  key: (req) => (req.userId ? String(req.userId) : byIp(req)),
  message: 'Too many payment attempts.',
});
