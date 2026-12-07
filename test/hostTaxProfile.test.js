/**
 * Tests for host tax & payout details, ID format checks, and field encryption.
 *
 * Run:  npm test
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

// A throwaway key for these tests only.
before(() => { process.env.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex'); });

const { default: taxIds } = await import('../utils/taxIds.js');
const { default: fieldCrypto } = await import('../utils/fieldCrypto.js');
const { default: profile } = await import('../services/hostTaxProfile.service.js');

/** A GSTIN with a correct check character, for the given state code and PAN. */
const gstinFor = (stateCode, pan) => {
  const first14 = `${stateCode}${pan}1Z`;
  return first14 + taxIds.gstinCheckChar(first14);
};

const PAN = 'ABCPE1234F'; // 4th letter P = individual

const form = (over = {}) => ({
  entityType: 'individual',
  pan: PAN,
  nameOnPan: 'Asha Rao',
  gstStatus: 'unregistered',
  acceptGstDeclaration: true,
  acceptHostAgreement: true,
  billingAddress: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' },
  payout: { holderName: 'Asha Rao', accountNumber: '123456789012', confirmAccountNumber: '123456789012', ifsc: 'SBIN0001234', bankName: 'SBI' },
  ...over,
});

const rejects = (input, field) =>
  assert.throws(() => profile.build(input), (err) => err.code === 'INVALID_TAX_PROFILE' && err.meta?.field === field);

/* --------------------------------- ID checks ------------------------------- */

test('GSTIN check character: a real-format GSTIN passes, one changed character fails', () => {
  const good = gstinFor('29', PAN);
  assert.equal(taxIds.isValidGstin(good), true);
  const typo = good.slice(0, 5) + (good[5] === 'B' ? 'C' : 'B') + good.slice(6);
  assert.equal(taxIds.isValidGstin(typo), false);
  assert.equal(taxIds.isValidGstin(`99${good.slice(2)}`), false); // unknown state code
});

test('PAN, IFSC, account number and pincode formats', () => {
  assert.equal(taxIds.isValidPan('abcpe1234f'), true);
  assert.equal(taxIds.isValidPan('ABCPE12345'), false);
  assert.equal(taxIds.isValidIfsc('SBIN0001234'), true);
  assert.equal(taxIds.isValidIfsc('SBIN1001234'), false); // 5th character must be 0
  assert.equal(taxIds.isValidAccountNumber('12345678'), false);
  assert.equal(taxIds.isValidAccountNumber('123456789012'), true);
  assert.equal(taxIds.isValidPincode('056001'), false);
});

test('the 4th PAN letter must match who is hosting', () => {
  assert.equal(taxIds.panMatchesEntity('ABCPE1234F', 'individual'), true);
  assert.equal(taxIds.panMatchesEntity('ABCCE1234F', 'individual'), false);
  assert.equal(taxIds.panMatchesEntity('ABCCE1234F', 'company'), true);
  assert.equal(taxIds.panMatchesEntity('ABCCE1234F', 'other'), true);
});

/* --------------------------------- encryption ------------------------------ */

test('encrypted values read back, differ each time, and reveal nothing', () => {
  const a = fieldCrypto.encrypt('123456789012');
  const b = fieldCrypto.encrypt('123456789012');
  assert.notEqual(a, b);
  assert.ok(!a.includes('123456789012'));
  assert.equal(fieldCrypto.decrypt(a), '123456789012');
});

test('a tampered encrypted value is rejected', () => {
  const enc = fieldCrypto.encrypt('ABCPE1234F');
  const parts = enc.split(':');
  const data = Buffer.from(parts[3], 'base64');
  data[0] ^= 1;
  parts[3] = data.toString('base64');
  assert.throws(() => fieldCrypto.decrypt(parts.join(':')));
});

test('without a key, saving sensitive details fails clearly instead of storing them in plain text', () => {
  const saved = process.env.FIELD_ENCRYPTION_KEY;
  delete process.env.FIELD_ENCRYPTION_KEY;
  try {
    assert.throws(() => fieldCrypto.encrypt('x'), (err) => err.code === 'ENCRYPTION_NOT_CONFIGURED');
    assert.throws(() => profile.build(form()), (err) => err.code === 'ENCRYPTION_NOT_CONFIGURED');
  } finally {
    process.env.FIELD_ENCRYPTION_KEY = saved;
  }
});

/* ------------------------------- building a profile ------------------------ */

test('an unregistered host: PAN and account stored encrypted, declaration for this year recorded', () => {
  const now = new Date('2026-12-05T10:00:00Z');
  const { tax, payoutDetails } = profile.build(form(), {}, now);

  assert.equal(fieldCrypto.decrypt(tax.panEnc), PAN);
  assert.equal(tax.panLast4, '234F');
  assert.equal(tax.gstStatus, 'unregistered');
  assert.equal(tax.gstin, undefined);
  assert.equal(tax.gstDeclarationFy, '2026-27');
  assert.equal(tax.stateCode, '29');
  assert.equal(fieldCrypto.decrypt(payoutDetails.accountNumberEnc), '123456789012');
  assert.equal(payoutDetails.accountLast4, '9012');
  assert.equal(payoutDetails.verified, false);
  assert.equal(JSON.stringify({ tax, payoutDetails }).includes('123456789012'), false);
});

test('a registered host: GSTIN must be valid and carry the same PAN', () => {
  const gstin = gstinFor('29', PAN);
  const { tax } = profile.build(form({ gstStatus: 'registered', gstin, acceptGstDeclaration: undefined }));
  assert.equal(tax.gstin, gstin);
  assert.equal(tax.gstDeclarationFy, undefined);

  rejects(form({ gstStatus: 'registered', gstin: gstinFor('29', 'ZZZPZ9999Z') }), 'gstin');
  rejects(form({ gstStatus: 'registered', gstin: 'NOTAGSTIN' }), 'gstin');
});

test('PAN fetched during DigiLocker KYC is marked as such', () => {
  assert.equal(profile.build(form(), { kycPan: 'abcpe1234f' }).tax.panSource, 'digilocker');
  assert.equal(profile.build(form(), { kycPan: 'ZZZPZ9999Z' }).tax.panSource, 'manual');
});

test('each mistake is reported against its field', () => {
  rejects(form({ entityType: 'robot' }), 'entityType');
  rejects(form({ pan: 'ABCPE12' }), 'pan');
  rejects(form({ entityType: 'company' }), 'pan');                    // individual PAN
  rejects(form({ nameOnPan: '  ' }), 'nameOnPan');
  rejects(form({ gstStatus: undefined }), 'gstStatus');
  rejects(form({ acceptGstDeclaration: false }), 'acceptGstDeclaration');
  rejects(form({ acceptHostAgreement: false }), 'acceptHostAgreement');
  rejects(form({ billingAddress: { ...form().billingAddress, state: 'Atlantis' } }), 'billingAddress.state');
  rejects(form({ billingAddress: { ...form().billingAddress, pincode: '1234' } }), 'billingAddress.pincode');
  rejects(form({ payout: { ...form().payout, confirmAccountNumber: '123456789013' } }), 'payout.confirmAccountNumber');
  rejects(form({ payout: { ...form().payout, ifsc: 'SBI0001' } }), 'payout.ifsc');
  rejects(form({ payout: { ...form().payout, accountNumber: 'abc', confirmAccountNumber: 'abc' } }), 'payout.accountNumber');
});

test('saving the form again keeps a verified account verified, unless the account changes', () => {
  const previousPayout = { accountNumber: '123456789012', ifsc: 'SBIN0001234', verified: true };
  assert.equal(profile.build(form(), { previousPayout }).payoutDetails.verified, true);

  const newAccount = { ...form().payout, accountNumber: '999988887777', confirmAccountNumber: '999988887777' };
  assert.equal(profile.build(form({ payout: newAccount }), { previousPayout }).payoutDetails.verified, false);

  const newIfsc = { ...form().payout, ifsc: 'HDFC0000001' };
  assert.equal(profile.build(form({ payout: newIfsc }), { previousPayout }).payoutDetails.verified, false);

  assert.equal(profile.build(form(), { previousPayout: { ...previousPayout, verified: false } }).payoutDetails.verified, false);
  assert.equal(profile.build(form()).payoutDetails.verified, false);
});

/* ----------------------------- completeness & view ------------------------- */

const stored = (input, now) => {
  const { tax, payoutDetails } = profile.build(input, {}, now);
  return { tax, payoutDetails };
};

test('an empty profile lists everything still needed', () => {
  assert.deepEqual(profile.missing({}), ['pan', 'gst', 'billing_address', 'host_agreement', 'bank_account']);
  assert.equal(profile.isComplete(undefined), false);
});

test('a saved profile is complete, until the financial year turns for an unregistered host', () => {
  const saved = stored(form(), new Date('2026-12-05T10:00:00Z'));
  assert.deepEqual(profile.missing(saved, new Date('2027-03-31T12:00:00Z')), []);
  assert.deepEqual(profile.missing(saved, new Date('2027-04-01T12:00:00Z')), ['gst_declaration']);
});

test('a registered host does not re-declare each year', () => {
  const saved = stored(form({ gstStatus: 'registered', gstin: gstinFor('29', PAN) }), new Date('2026-12-05T10:00:00Z'));
  assert.deepEqual(profile.missing(saved, new Date('2028-06-01T00:00:00Z')), []);
});

test('financial years start on 1 April, India time', () => {
  assert.equal(profile.financialYear(new Date('2027-03-31T18:00:00Z')), '2026-27'); // 31 Mar 23:30 IST
  assert.equal(profile.financialYear(new Date('2027-03-31T19:00:00Z')), '2027-28'); // 1 Apr 00:30 IST
});

test('the public view is masked and never contains encrypted or full values', () => {
  const saved = stored(form());
  const view = profile.toPublic(saved);
  const json = JSON.stringify(view);

  assert.equal(view.panMasked, 'XXXXXX234F');
  assert.equal(view.payout.accountMasked, 'XXXXXX9012');
  assert.equal(view.complete, true);
  assert.ok(!json.includes(PAN));
  assert.ok(!json.includes('123456789012'));
  assert.ok(!json.includes('v1:'));
});

test('before anything is saved, the PAN from KYC is offered to prefill the form', () => {
  assert.equal(profile.toPublic({}, { kycPan: 'abcpe1234f' }).prefillPan, 'ABCPE1234F');
  assert.equal(profile.toPublic(stored(form()), { kycPan: PAN }).prefillPan, null);
});
