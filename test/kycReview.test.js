/**
 * Tests for the automatic KYC review checks.
 *
 * Run:  npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { default: kyc } = await import('../services/kycReview.service.js');

const now = new Date('2026-12-05T06:00:00Z');
const good = {
  user: { name: 'Asha Rao', dateOfBirth: new Date('1990-08-15T00:00:00Z'), status: 'active', aadhaar: true, face: true, faceMatchPercent: 92 },
  aadhaar: { name: 'Asha Rao', dob: '15-08-1990', maskedAadhaar: 'xxxxxxxx7845' },
  pan: { panNumber: 'ABCPE1234F', nameOnPan: 'ASHA RAO' },
  duplicateOf: null,
  taxProfile: { panLast4: '234F' },
  now,
};
const byKey = (checks) => Object.fromEntries(checks.map((c) => [c.key, c.result]));

test('names: same words match; a missing middle name is partial; different people mismatch', () => {
  assert.equal(kyc.compareNames('Asha Rao', 'ASHA  RAO'), 'match');
  assert.equal(kyc.compareNames('Asha Rao', 'Rao Asha'), 'match');
  assert.equal(kyc.compareNames('Asha Kumari Rao', 'Asha Rao'), 'partial');
  assert.equal(kyc.compareNames('Asha R. Rao', 'Asha Rao'), 'match'); // initials ignored
  assert.equal(kyc.compareNames('Ravi Kumar', 'Asha Rao'), 'mismatch');
  assert.equal(kyc.compareNames('', 'Asha'), 'unknown');
});

test('dates: DigiLocker and app formats are read the same way', () => {
  assert.equal(kyc.parseDob('15-08-1990'), '1990-08-15');
  assert.equal(kyc.parseDob('15/08/1990'), '1990-08-15');
  assert.equal(kyc.parseDob('1990-08-15T00:00:00.000Z'), '1990-08-15');
  assert.equal(kyc.parseDob('Aug 1990'), null);
  assert.equal(kyc.ageOn('2008-12-06', now), 17); // birthday tomorrow
  assert.equal(kyc.ageOn('2008-12-05', now), 18);
});

test('a clean record passes every check and reads as verified', () => {
  const checks = kyc.runChecks(good);
  assert.deepEqual(byKey(checks), { name_profile: 'pass', name_pan: 'pass', dob: 'pass', age: 'pass', face: 'pass', duplicate: 'pass', pan_tax: 'pass' });
  assert.equal(kyc.verdict({ user: good.user, meonStatus: 'verified', checks }), 'verified');
});

test('the screenshot case: Aadhaar verified, selfie at 6.9% — face fails and the record needs review', () => {
  const user = { ...good.user, face: false, faceUrl: 'https://x/face.jpg', faceMatchPercent: 6.9 };
  const checks = kyc.runChecks({ ...good, user });
  const face = checks.find((c) => c.key === 'face');
  assert.equal(face.result, 'fail');
  assert.match(face.detail, /6\.9%/);
  assert.equal(kyc.verdict({ user, meonStatus: 'verified', checks }), 'needs_review');
});

test('problems are flagged: other name, other birth date, under 18, Aadhaar on another account, different PAN', () => {
  const checks = kyc.runChecks({
    ...good,
    user: { ...good.user, name: 'Ravi Kumar', dateOfBirth: new Date('1991-01-01T00:00:00Z') },
    aadhaar: { ...good.aadhaar, dob: '06-12-2008' },
    duplicateOf: { _id: 'u2', name: 'Asha', phone: '9000000009' },
    taxProfile: { panLast4: '999Z' },
  });
  const r = byKey(checks);
  assert.equal(r.name_profile, 'fail');
  assert.equal(r.dob, 'fail');
  assert.equal(r.age, 'fail');
  assert.equal(r.duplicate, 'fail');
  assert.equal(r.pan_tax, 'fail');
});

test('nothing fetched yet: checks are unknown and the record is not started', () => {
  const user = { name: 'New User', status: 'active' };
  const checks = kyc.runChecks({ user, aadhaar: {}, pan: {}, duplicateOf: null, now });
  assert.ok(checks.every((c) => c.result === 'unknown'));
  assert.equal(kyc.verdict({ user, meonStatus: 'not_started', checks }), 'not_started');
  assert.equal(kyc.verdict({ user, meonStatus: 'link_generated', checks }), 'in_progress');
});

test('a suspended account is flagged', () => {
  const checks = kyc.runChecks({ ...good, user: { ...good.user, status: 'suspended' } });
  assert.equal(byKey(checks).account, 'fail');
});

test('PAN is shown masked', () => {
  assert.equal(kyc.maskPan('abcpe1234f'), 'XXXXXX234F');
  assert.equal(kyc.maskPan(''), null);
});
