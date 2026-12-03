import User from '../models/user.model.js';

/**
 * One Aadhaar = one account.
 *
 * DigiLocker/Meon never returns the full Aadhaar number, only a masked one
 * (e.g. "xxxxxxxx7845"). An Aadhaar is therefore identified by its last four
 * digits together with the holder's date of birth and name, exactly as
 * returned by DigiLocker; all three matching means the same person.
 *
 * Deleted accounts don't count, so someone who deletes their account can
 * verify a new one (same as phone/email being released on delete).
 */

const digits = (s = '') => String(s).replace(/\D/g, '');
const normName = (s = '') =>
  String(s).toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Returns another active, Aadhaar-verified account holding the same Aadhaar
 * as [aadhaar] (the fields saved from DigiLocker), or null.
 */
export async function findAadhaarOwner(aadhaar = {}, excludeUserId) {
  const last4 = digits(aadhaar.maskedAadhaar).slice(-4);
  const dob = digits(aadhaar.dob);
  const name = normName(aadhaar.name);
  if (!dob || !name) return null; // not enough to identify anyone

  const filter = {
    _id: { $ne: excludeUserId },
    status: { $ne: 'deleted' },
    aadhaar: true,
  };
  if (last4.length === 4) {
    filter['meonKyc.aadhaar.maskedAadhaar'] = { $regex: `${last4}\\s*$` };
  }

  const candidates = await User.find(filter)
    .select('meonKyc.aadhaar.name meonKyc.aadhaar.dob meonKyc.aadhaar.maskedAadhaar')
    .lean();

  return (
    candidates.find((c) => {
      const a = c.meonKyc?.aadhaar || {};
      if (digits(a.dob) !== dob || normName(a.name) !== name) return false;
      return last4.length !== 4 || digits(a.maskedAadhaar).slice(-4) === last4;
    }) || null
  );
}
