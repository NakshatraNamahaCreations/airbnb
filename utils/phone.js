/**
 * Indian mobile numbers in one form: 10 digits, starting 6-9.
 * Accepts "+91 98765 43210", "919876543210", "09876543210", "98765-43210".
 * Returns null when it isn't a valid Indian mobile number.
 *
 * Every account on live stores this 10-digit form (checked 8 Dec 2026), so
 * OTP start, verify and register must all use this to find the same session.
 */
export const normalizeIndianMobile = (raw) => {
  let n = String(raw ?? '').replace(/\D/g, '');
  if (n.length === 12 && n.startsWith('91')) n = n.slice(2);
  if (n.length === 11 && n.startsWith('0')) n = n.slice(1);
  return /^[6-9]\d{9}$/.test(n) ? n : null;
};

/** Digits only, for keys and lookups where the number may not be valid. */
export const phoneDigits = (raw) => String(raw ?? '').replace(/\D/g, '');
