/**
 * A host's tax and payout details: PAN, GST status, billing address and the
 * bank account payouts go to.
 *
 * Why each is needed:
 *   PAN              income tax (TDS) is deducted from payouts against it; without
 *                    one the rate is far higher, so hosting needs a PAN
 *   GST status       decides who charges GST on the stay: the host (registered,
 *                    with a GSTIN) or the platform (unregistered)
 *   billing address  its state decides which GST applies on our invoices to the host
 *   bank account     where payouts are sent
 *
 * The full PAN and account number are stored encrypted (utils/fieldCrypto.js)
 * and leave this service only masked.
 */
import fieldCrypto from '../utils/fieldCrypto.js';
import taxIds from '../utils/taxIds.js';
import { ValidationError } from '../utils/error.js';

/** Bump when the declaration wording changes; hosts then confirm again. */
const GST_DECLARATION_VERSION = '2026-12';
const GST_DECLARATION_TEXT =
  'I am not registered under GST and am not required to be registered. I will provide my GSTIN ' +
  'and update these details before my taxable supplies cross the registration limit, or if I ' +
  'register for any other reason.';

/** Bump when the host terms change; hosts then accept again before listing. */
const HOST_AGREEMENT_VERSION = '2026-12';

/** Indian financial year of a date, e.g. "2026-27" (it starts on 1 April). */
const financialYear = (date = new Date()) => {
  // Financial years follow India time.
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

const fail = (field, message) => {
  throw new ValidationError('INVALID_TAX_PROFILE', message, { field });
};

const text = (v, field, label, max = 200) => {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!s) fail(field, `${label} is required`);
  if (s.length > max) fail(field, `${label} is too long`);
  return s;
};

/**
 * Validate a full submission and build the fields to store.
 *
 * @param {object} input        the host's form
 * @param {object} [ctx]
 * @param {string} [ctx.kycPan]          PAN fetched from DigiLocker during KYC, if any
 * @param {{accountNumber: string, ifsc: string, verified: boolean}|null} [ctx.previousPayout]  the account saved before: { accountNumber, ifsc, verified }
 * @param {Date}   [now]
 * @returns {{ tax: object, payoutDetails: object }}
 */
const build = (input = {}, { kycPan, previousPayout } = {}, now = new Date()) => {
  const entityType = input.entityType;
  if (!taxIds.ENTITY_TYPES.includes(entityType)) fail('entityType', 'Choose who you are hosting as');

  const pan = taxIds.clean(input.pan);
  if (!taxIds.isValidPan(pan)) fail('pan', 'Enter a valid PAN (for example ABCDE1234F)');
  if (!taxIds.panMatchesEntity(pan, entityType)) {
    fail('pan', 'This PAN does not match the type of host you selected');
  }
  const nameOnPan = text(input.nameOnPan, 'nameOnPan', 'Name as on PAN', 120);

  const gstStatus = input.gstStatus;
  if (!['registered', 'unregistered'].includes(gstStatus)) fail('gstStatus', 'Tell us whether you are registered for GST');

  const address = input.billingAddress || {};
  const billingAddress = {
    line1: text(address.line1, 'billingAddress.line1', 'Address', 300),
    city: text(address.city, 'billingAddress.city', 'City', 80),
    state: text(address.state, 'billingAddress.state', 'State', 60),
    pincode: String(address.pincode ?? '').trim(),
  };
  const stateCode = taxIds.GST_STATE_CODES[billingAddress.state];
  if (!stateCode) fail('billingAddress.state', 'Choose your state from the list');
  if (!taxIds.isValidPincode(billingAddress.pincode)) fail('billingAddress.pincode', 'Enter a valid 6-digit pincode');

  const tax = {
    entityType,
    panEnc: fieldCrypto.encrypt(pan),
    panLast4: pan.slice(-4),
    nameOnPan,
    panSource: kycPan && taxIds.clean(kycPan) === pan ? 'digilocker' : 'manual',
    gstStatus,
    billingAddress,
    stateCode,
    updatedAt: now,
  };

  if (gstStatus === 'registered') {
    const gstin = taxIds.clean(input.gstin);
    if (!taxIds.isValidGstin(gstin)) fail('gstin', 'Enter a valid 15-character GSTIN');
    if (taxIds.panOfGstin(gstin) !== pan) fail('gstin', 'This GSTIN belongs to a different PAN');
    tax.gstin = gstin;
    tax.gstDeclarationVersion = undefined;
    tax.gstDeclarationFy = undefined;
    tax.gstDeclarationAcceptedAt = undefined;
  } else {
    if (input.acceptGstDeclaration !== true) {
      fail('acceptGstDeclaration', 'Confirm the GST declaration to continue');
    }
    tax.gstin = undefined;
    tax.gstDeclarationVersion = GST_DECLARATION_VERSION;
    tax.gstDeclarationFy = financialYear(now);
    tax.gstDeclarationAcceptedAt = now;
  }

  if (input.acceptHostAgreement !== true) {
    fail('acceptHostAgreement', 'Accept the host terms to continue');
  }
  tax.hostAgreementVersion = HOST_AGREEMENT_VERSION;
  tax.hostAgreementAcceptedAt = now;

  const bank = input.payout || {};
  const holderName = text(bank.holderName, 'payout.holderName', 'Account holder name', 120);
  const accountNumber = taxIds.clean(bank.accountNumber);
  if (!taxIds.isValidAccountNumber(accountNumber)) fail('payout.accountNumber', 'Enter a valid bank account number');
  if (taxIds.clean(bank.confirmAccountNumber) !== accountNumber) {
    fail('payout.confirmAccountNumber', 'The account numbers do not match');
  }
  const ifsc = taxIds.clean(bank.ifsc);
  if (!taxIds.isValidIfsc(ifsc)) fail('payout.ifsc', 'Enter a valid IFSC (for example SBIN0001234)');

  const payoutDetails = {
    holderName,
    accountNumberEnc: fieldCrypto.encrypt(accountNumber),
    accountLast4: accountNumber.slice(-4),
    ifsc,
    bankName: String(bank.bankName ?? '').trim().slice(0, 120),
    // An admin (or a penny-drop check, later) confirms the account. Saving the
    // form again (e.g. the yearly GST declaration) keeps that, but a different
    // account or IFSC always needs confirming again.
    verified: !!previousPayout?.verified
      && previousPayout.accountNumber === accountNumber
      && taxIds.clean(previousPayout.ifsc) === ifsc,
    updatedAt: now,
  };

  return { tax, payoutDetails };
};

/** What is still missing before this host can list (empty = complete). */
const missing = (hostProfile = {}, now = new Date()) => {
  const tax = hostProfile.tax || {};
  const payout = hostProfile.payoutDetails || {};
  const out = [];
  if (!tax.panLast4 || !tax.nameOnPan || !tax.entityType) out.push('pan');
  if (!tax.gstStatus) out.push('gst');
  else if (tax.gstStatus === 'registered' && !tax.gstin) out.push('gst');
  else if (tax.gstStatus === 'unregistered' &&
    (tax.gstDeclarationVersion !== GST_DECLARATION_VERSION || tax.gstDeclarationFy !== financialYear(now))) {
    out.push('gst_declaration');
  }
  if (!tax.stateCode || !tax.billingAddress?.pincode) out.push('billing_address');
  if (tax.hostAgreementVersion !== HOST_AGREEMENT_VERSION) out.push('host_agreement');
  if (!payout.accountLast4 || !payout.ifsc || !payout.holderName) out.push('bank_account');
  return out;
};

const isComplete = (hostProfile, now) => missing(hostProfile, now).length === 0;

/** Safe view for the host (and admins): masked, no encrypted values. */
const toPublic = (hostProfile = {}, { kycPan } = {}, now = new Date()) => {
  const tax = hostProfile.tax || {};
  const payout = hostProfile.payoutDetails || {};
  const prefillPan = !tax.panLast4 && kycPan && taxIds.isValidPan(kycPan) ? taxIds.clean(kycPan) : null;
  return {
    entityType: tax.entityType || null,
    panMasked: tax.panLast4 ? `XXXXXX${tax.panLast4}` : null,
    nameOnPan: tax.nameOnPan || null,
    panSource: tax.panSource || null,
    // PAN found during DigiLocker KYC, offered to fill the form. It is the
    // host's own PAN, shown only to them.
    prefillPan,
    gstStatus: tax.gstStatus || null,
    gstin: tax.gstin || null,
    gstDeclaration: {
      version: GST_DECLARATION_VERSION,
      text: GST_DECLARATION_TEXT,
      acceptedForYear: tax.gstDeclarationFy || null,
      currentYear: financialYear(now),
    },
    billingAddress: tax.billingAddress?.line1 ? tax.billingAddress : null,
    hostAgreement: {
      version: HOST_AGREEMENT_VERSION,
      acceptedVersion: tax.hostAgreementVersion || null,
      acceptedAt: tax.hostAgreementAcceptedAt || null,
    },
    payout: payout.accountLast4
      ? {
        holderName: payout.holderName,
        accountMasked: `XXXXXX${payout.accountLast4}`,
        ifsc: payout.ifsc,
        bankName: payout.bankName || null,
        verified: !!payout.verified,
      }
      : null,
    updatedAt: tax.updatedAt || null,
    missing: missing(hostProfile, now),
    complete: isComplete(hostProfile, now),
  };
};

export default {
  GST_DECLARATION_VERSION,
  GST_DECLARATION_TEXT,
  HOST_AGREEMENT_VERSION,
  financialYear,
  build,
  missing,
  isComplete,
  toPublic,
};
