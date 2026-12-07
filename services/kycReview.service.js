/**
 * Automatic checks shown to an admin reviewing a user's KYC. Pure functions:
 * the controller loads the records and passes them in.
 *
 * Each check is { key, label, result: 'pass'|'warn'|'fail'|'unknown', detail }.
 * They help a reviewer spot problems; they don't change anything by themselves.
 */

/** Lowercase letters only, split into words. "Asha  R. Rao" -> ['asha', 'r', 'rao'] */
const nameWords = (s = '') =>
  String(s).toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);

/**
 * How well two names agree:
 *   match    same words (order and single-letter initials aside)
 *   partial  share at least one full word (e.g. a missing surname)
 *   mismatch nothing in common
 */
const compareNames = (a, b) => {
  const wa = nameWords(a);
  const wb = nameWords(b);
  if (wa.length === 0 || wb.length === 0) return 'unknown';
  const full = (w) => w.filter((x) => x.length > 1);
  const fa = new Set(full(wa));
  const fb = new Set(full(wb));
  const shared = [...fa].filter((x) => fb.has(x)).length;
  if (shared > 0 && shared === fa.size && shared === fb.size) return 'match';
  // One is the other plus/minus initials, e.g. "Asha Rao" vs "Asha R Rao"
  if (shared > 0 && (shared === fa.size || shared === fb.size)) return 'partial';
  if (shared > 0) return 'partial';
  return 'mismatch';
};

/**
 * Parse the date formats DigiLocker and the app use into 'YYYY-MM-DD':
 * DD-MM-YYYY, DD/MM/YYYY, YYYY-MM-DD, or an ISO date-time.
 */
const parseDob = (v) => {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).trim();
  let m = /^(\d{2})[-/.](\d{2})[-/.](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
};

/** Whole years between a YYYY-MM-DD birth date and `now`. */
const ageOn = (dob, now = new Date()) => {
  if (!dob) return null;
  const [y, m, d] = dob.split('-').map(Number);
  let age = now.getUTCFullYear() - y;
  const beforeBirthday = now.getUTCMonth() + 1 < m || (now.getUTCMonth() + 1 === m && now.getUTCDate() < d);
  if (beforeBirthday) age -= 1;
  return age;
};

const isoOf = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/**
 * @param {object} p
 * @param {object} p.user              the user (name, dateOfBirth, status, aadhaar, face, faceMatchPercent)
 * @param {object} p.aadhaar           meonKyc.aadhaar
 * @param {object} p.pan               meonKyc.pan
 * @param {object|null} p.duplicateOf  another active verified account with this Aadhaar, or null
 * @param {object} p.taxProfile        hostProfile.tax (panLast4, nameOnPan) or undefined
 * @param {Date}   [p.now]
 */
const runChecks = ({ user, aadhaar = {}, pan = {}, duplicateOf, taxProfile, now = new Date() }) => {
  const checks = [];
  const add = (key, label, result, detail) => checks.push({ key, label, result, detail });
  const hasAadhaar = !!(aadhaar.name || aadhaar.maskedAadhaar);

  // Aadhaar name vs the name on the account
  if (!hasAadhaar) {
    add('name_profile', 'Name on Aadhaar matches the account', 'unknown', 'Aadhaar details not fetched yet.');
  } else {
    const r = compareNames(aadhaar.name, user.name);
    add('name_profile', 'Name on Aadhaar matches the account',
      r === 'match' ? 'pass' : r === 'partial' ? 'warn' : r === 'mismatch' ? 'fail' : 'unknown',
      `Aadhaar: “${aadhaar.name || '—'}” · Account: “${user.name || '—'}”`);
  }

  // PAN name vs Aadhaar name
  if (pan.nameOnPan && aadhaar.name) {
    const r = compareNames(pan.nameOnPan, aadhaar.name);
    add('name_pan', 'Name on PAN matches Aadhaar',
      r === 'match' ? 'pass' : r === 'partial' ? 'warn' : 'fail',
      `PAN: “${pan.nameOnPan}” · Aadhaar: “${aadhaar.name}”`);
  } else {
    add('name_pan', 'Name on PAN matches Aadhaar', 'unknown',
      pan.panNumber ? 'PAN has no name from DigiLocker.' : 'No PAN fetched from DigiLocker.');
  }

  // Date of birth: Aadhaar vs account, and age
  const aadhaarDob = parseDob(aadhaar.dob);
  const accountDob = isoOf(user.dateOfBirth);
  if (aadhaarDob && accountDob) {
    add('dob', 'Date of birth matches the account', aadhaarDob === accountDob ? 'pass' : 'fail',
      `Aadhaar: ${aadhaarDob} · Account: ${accountDob}`);
  } else {
    add('dob', 'Date of birth matches the account', 'unknown',
      aadhaarDob ? 'No date of birth on the account.' : 'No date of birth from Aadhaar.');
  }
  const age = ageOn(aadhaarDob || accountDob, now);
  if (age === null) add('age', 'At least 18 years old', 'unknown', 'No date of birth to check.');
  else add('age', 'At least 18 years old', age >= 18 ? 'pass' : 'fail', `${age} years old`);

  // Face
  const pct = typeof user.faceMatchPercent === 'number' ? user.faceMatchPercent : null;
  if (user.face === true) {
    add('face', 'Selfie matches the Aadhaar photo', 'pass', pct ? `${pct}% match` : 'Verified');
  } else if (user.faceUrl || pct) {
    add('face', 'Selfie matches the Aadhaar photo', 'fail',
      pct !== null ? `Only ${pct}% match: the selfie did not match the Aadhaar photo.` : 'Face verification did not pass.');
  } else {
    add('face', 'Selfie matches the Aadhaar photo', 'unknown', 'No selfie taken yet.');
  }

  // One Aadhaar, one account
  if (!hasAadhaar) add('duplicate', 'Aadhaar not used by another account', 'unknown', 'Aadhaar details not fetched yet.');
  else if (duplicateOf) {
    add('duplicate', 'Aadhaar not used by another account', 'fail',
      `Also verified on ${duplicateOf.name || 'another account'} (${duplicateOf.phone || duplicateOf._id}).`);
  } else add('duplicate', 'Aadhaar not used by another account', 'pass', 'No other active account holds this Aadhaar.');

  // PAN given for hosting vs PAN from DigiLocker
  if (taxProfile?.panLast4 && pan.panNumber) {
    const same = String(pan.panNumber).toUpperCase().endsWith(taxProfile.panLast4);
    add('pan_tax', 'Hosting PAN matches the DigiLocker PAN', same ? 'pass' : 'fail',
      same ? 'Same PAN.' : `Hosting PAN ends ${taxProfile.panLast4}; DigiLocker PAN is different.`);
  } else if (taxProfile?.panLast4) {
    add('pan_tax', 'Hosting PAN matches the DigiLocker PAN', 'unknown', 'No PAN from DigiLocker to compare.');
  }

  // Account standing
  if (user.status && user.status !== 'active') {
    add('account', 'Account is active', 'fail', `Account is ${user.status}.`);
  }

  return checks;
};

/**
 * One overall reading for the page header:
 *   verified      Aadhaar and face verified, no failed check
 *   needs_review  any failed check, or a step failed
 *   in_progress   started but not finished
 *   not_started
 */
const verdict = ({ user, meonStatus, checks }) => {
  const failed = checks.some((c) => c.result === 'fail');
  if (user.aadhaar === true && user.face === true && !failed) return 'verified';
  if (failed || meonStatus === 'failed') return 'needs_review';
  if (user.aadhaar || meonStatus && meonStatus !== 'not_started') return 'in_progress';
  return 'not_started';
};

/** "XXXXXX234F" */
const maskPan = (pan) => (pan ? `XXXXXX${String(pan).slice(-4).toUpperCase()}` : null);

export default { nameWords, compareNames, parseDob, ageOn, runChecks, verdict, maskPan };
