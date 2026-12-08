import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkConfig } from '../utils/configCheck.js';

const good = {
  NODE_ENV: 'production',
  JWT_SECRET: 'jwt-secret-value-123',
  FIELD_ENCRYPTION_KEY: 'a'.repeat(64),
  AADHAAR_KEY_SECRET: 'aadhaar-secret-value',
  BULK_SMS_API_ID: 'sms-id-value',
  BULK_SMS_API_PASSWORD: 'sms-password-value',
  RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(32),
  RAZORPAY_KEY_ID: 'rzp_live_value',
  RAZORPAY_KEY_SECRET: 'rzp-secret-value',
  REVIEW_LOGINS: '',
};
const run = (env) => checkConfig(env, () => {});

test('a complete production config has no warnings', () => {
  assert.deepEqual(run(good), []);
});

test('each missing or bad setting is named', () => {
  const w = run({ ...good, NODE_ENV: 'testing', FIELD_ENCRYPTION_KEY: 'short', AADHAAR_KEY_SECRET: '', BULK_SMS_API_ID: '', RAZORPAY_WEBHOOK_SECRET: 'https://api.example.com/api/v1/payments/razorpay/webhook' }).join('\n');
  assert.match(w, /NODE_ENV is "testing"/);
  assert.match(w, /FIELD_ENCRYPTION_KEY is not 64 hex characters/);
  assert.match(w, /AADHAAR_KEY_SECRET is not set/);
  assert.match(w, /BULK_SMS_API_ID/);
  assert.match(w, /RAZORPAY_WEBHOOK_SECRET looks like a URL/);
});

test('never prints a setting value', () => {
  const env = { ...good, NODE_ENV: 'production', FIELD_ENCRYPTION_KEY: 'not-hex-secret-material', RAZORPAY_WEBHOOK_SECRET: 'https://secret-host.example/hook' };
  const lines = [];
  checkConfig(env, (m) => lines.push(m));
  const out = lines.join('\n');
  for (const v of ['not-hex-secret-material', 'secret-host.example', 'jwt-secret-value-123', 'sms-password-value', 'rzp-secret-value']) {
    assert.ok(!out.includes(v), `printed ${v}`);
  }
});
