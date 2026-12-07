/**
 * Format checks for Indian tax and bank identifiers. These catch typos; they
 * do not prove the number is issued to this person (that needs a lookup with
 * the tax department or a verification provider).
 */

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_RE = /^[0-9]{9,18}$/;
const PINCODE_RE = /^[1-9][0-9]{5}$/;

/** 4th character of a PAN says what kind of holder it is. */
const PAN_HOLDER_CHAR = {
  individual: 'P',
  huf: 'H',
  company: 'C',
  firm: 'F', // partnership firm or LLP
};
const ENTITY_TYPES = ['individual', 'huf', 'firm', 'company', 'other'];

/** GST state codes for the states the app supports. */
const GST_STATE_CODES = {
  'Jammu and Kashmir': '01',
  'Himachal Pradesh': '02',
  'Punjab': '03',
  'Uttarakhand': '05',
  'Haryana': '06',
  'Delhi': '07',
  'Rajasthan': '08',
  'Uttar Pradesh': '09',
  'Bihar': '10',
  'Sikkim': '11',
  'Arunachal Pradesh': '12',
  'Nagaland': '13',
  'Manipur': '14',
  'Mizoram': '15',
  'Tripura': '16',
  'Meghalaya': '17',
  'Assam': '18',
  'West Bengal': '19',
  'Jharkhand': '20',
  'Odisha': '21',
  'Chhattisgarh': '22',
  'Madhya Pradesh': '23',
  'Gujarat': '24',
  'Maharashtra': '27',
  'Karnataka': '29',
  'Goa': '30',
  'Kerala': '32',
  'Tamil Nadu': '33',
  'Telangana': '36',
  'Andhra Pradesh': '37',
  'Ladakh': '38',
};
const STATE_BY_GST_CODE = Object.fromEntries(Object.entries(GST_STATE_CODES).map(([name, code]) => [code, name]));

const clean = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();

const isValidPan = (pan) => PAN_RE.test(clean(pan));

/** Does the PAN's holder character fit the entity type? ('other' fits any.) */
const panMatchesEntity = (pan, entityType) => {
  const expected = PAN_HOLDER_CHAR[entityType];
  return !expected || clean(pan)[3] === expected;
};

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The 15th (check) character for the first 14 characters of a GSTIN. */
const gstinCheckChar = (first14) => {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = GSTIN_CHARS.indexOf(first14[i]);
    if (value < 0) return null;
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
};

/** Format, known state code, and check character all correct. */
const isValidGstin = (gstin) => {
  const g = clean(gstin);
  if (!GSTIN_RE.test(g)) return false;
  if (!STATE_BY_GST_CODE[g.slice(0, 2)]) return false;
  return gstinCheckChar(g.slice(0, 14)) === g[14];
};

/** A GSTIN contains its holder's PAN in characters 3 to 12. */
const panOfGstin = (gstin) => clean(gstin).slice(2, 12);

const isValidIfsc = (ifsc) => IFSC_RE.test(clean(ifsc));
const isValidAccountNumber = (n) => ACCOUNT_RE.test(clean(n));
const isValidPincode = (p) => PINCODE_RE.test(String(p || '').trim());

export default {
  ENTITY_TYPES,
  GST_STATE_CODES,
  STATE_BY_GST_CODE,
  clean,
  isValidPan,
  panMatchesEntity,
  gstinCheckChar,
  isValidGstin,
  panOfGstin,
  isValidIfsc,
  isValidAccountNumber,
  isValidPincode,
};
