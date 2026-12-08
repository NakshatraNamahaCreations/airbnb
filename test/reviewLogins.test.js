import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewLogins, reviewOtpFor } from '../utils/reviewLogins.js';
import { normalizeIndianMobile } from '../utils/phone.js';

test('review logins: unset keeps the existing pair; set replaces it; empty turns it off', () => {
  assert.equal(reviewOtpFor('1234567890', {}), '123456');
  assert.equal(reviewOtpFor('1234567890', { REVIEW_LOGINS: '1112223334:654321' }), null);
  assert.equal(reviewOtpFor('1112223334', { REVIEW_LOGINS: '1112223334:654321' }), '654321');
  assert.equal(reviewLogins({ REVIEW_LOGINS: '' }).size, 0);
  // Malformed pairs are ignored.
  assert.equal(reviewLogins({ REVIEW_LOGINS: '123:1, 1112223334:12345, 1112223334:654321' }).size, 1);
});

test('phone normalising: one 10-digit form, or null', () => {
  for (const raw of ['9876543210', '+91 98765 43210', '919876543210', '09876543210', '98765-43210']) {
    assert.equal(normalizeIndianMobile(raw), '9876543210', raw);
  }
  for (const raw of ['1234567890', '0987654321', '98765', '', null, '+1 415 555 0100']) {
    assert.equal(normalizeIndianMobile(raw), null, String(raw));
  }
});
