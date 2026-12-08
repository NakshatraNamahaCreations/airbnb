/**
 * Startup check of server settings. Warns, never stops the server, and never
 * prints a setting's value: only whether it is set and usable.
 *
 * Returns the list of warnings (also logged) so tests can check it.
 */
export const checkConfig = (env = process.env, log = (msg) => console.warn(`⚠️  config: ${msg}`)) => {
  const warnings = [];
  const warn = (msg) => { warnings.push(msg); log(msg); };

  if (!env.JWT_SECRET) warn('JWT_SECRET is not set: nobody can sign in.');

  if (env.NODE_ENV !== 'production' && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
    warn(`NODE_ENV is "${env.NODE_ENV ?? ''}". Use "production" on the live server.`);
  }

  if (!/^[0-9a-fA-F]{64}$/.test(env.FIELD_ENCRYPTION_KEY || '')) {
    warn(`FIELD_ENCRYPTION_KEY is ${env.FIELD_ENCRYPTION_KEY ? 'not 64 hex characters' : 'not set'}: hosts cannot save PAN or bank details. Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
  }

  if (!env.AADHAAR_KEY_SECRET) {
    warn('AADHAAR_KEY_SECRET is not set, so the Aadhaar duplicate check uses JWT_SECRET. Set AADHAAR_KEY_SECRET to the current JWT_SECRET value before ever changing JWT_SECRET, or existing Aadhaar matches stop working.');
  }

  if (!env.BULK_SMS_API_ID || !env.BULK_SMS_API_PASSWORD) {
    warn('BULK_SMS_API_ID / BULK_SMS_API_PASSWORD are not set: OTP SMS uses the built-in credentials. Set them, then change the SMS password.');
  }

  const webhook = env.RAZORPAY_WEBHOOK_SECRET || '';
  if (!webhook) warn('RAZORPAY_WEBHOOK_SECRET is not set: Razorpay webhooks are refused.');
  else if (/^https?:\/\//i.test(webhook) || webhook.length < 16) {
    warn('RAZORPAY_WEBHOOK_SECRET looks like a URL or is very short. Use a long random string (and the same in the Razorpay dashboard).');
  }

  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) warn('RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set: payments fail.');

  if (env.REVIEW_LOGINS === undefined) {
    warn('REVIEW_LOGINS is not set: the store-review sign-in uses the number and code written in the code. Set REVIEW_LOGINS (or set it empty to turn review sign-in off).');
  }

  return warnings;
};
