/**
 * Fixed-OTP sign-in for app-store review (Google Play / App Store). These
 * numbers skip the SMS gateway and always accept their own code. They behave
 * like any other user once signed in. Keep the list tiny and review-only.
 *
 * Set on the server as REVIEW_LOGINS="<10 digits>:<6 digits>[,...]".
 * When unset, the number and code the store listings were given before this
 * setting existed still work, and startup warns (see utils/configCheck.js).
 * REVIEW_LOGINS="" (set but empty) turns review sign-in off.
 */
const LEGACY = '1234567890:123456';

export const reviewLogins = (env = process.env) => {
  const raw = env.REVIEW_LOGINS ?? LEGACY;
  const map = new Map();
  for (const pair of String(raw).split(',')) {
    const [phone, otp] = pair.split(':').map((s) => (s || '').trim());
    if (/^\d{10}$/.test(phone) && /^\d{6}$/.test(otp)) map.set(phone, otp);
  }
  return map;
};

/** The fixed code for this review number (10 digits), or null. */
export const reviewOtpFor = (digits, env = process.env) => reviewLogins(env).get(String(digits || '')) || null;
