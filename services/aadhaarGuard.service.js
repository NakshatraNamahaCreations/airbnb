import crypto from 'crypto';
import User from '../models/user.model.js';
import KycIdentity from '../models/kycIdentity.model.js';

/**
 * One Aadhaar = one active verified account.
 *
 * DigiLocker/Meon never returns the full Aadhaar number, only a masked one
 * (e.g. "xxxxxxxx7845"). An Aadhaar is therefore identified by its last four
 * digits together with the holder's date of birth and name, exactly as
 * returned by DigiLocker; all three matching means the same person.
 *
 * Two layers, both on the server:
 *  1. findAadhaarOwner() looks for another active verified account holding
 *     the same Aadhaar (also covers accounts verified before layer 2 existed).
 *  2. claimAadhaar() records the Aadhaar in KycIdentity, whose unique key makes
 *     simultaneous verifications on two accounts impossible to both succeed.
 *
 * Deleted accounts release their Aadhaar (row removed on delete, and a
 * leftover row of a deleted account is taken over), so the same person can
 * verify a fresh registration.
 */

const digits = (s = '') => String(s).replace(/\D/g, '');
const normName = (s = '') =>
  String(s).toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();

// Keyed hash so the stored value can't be reversed or matched without the
// server secret. Must stay the same once set, or existing keys stop matching.
// Falls back to JWT_SECRET, which is what live has used so far; never to a
// fixed word anyone can read here.
const KEY_SECRET = () => {
  const secret = process.env.AADHAAR_KEY_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error('AADHAAR_KEY_SECRET (or JWT_SECRET) is not set');
  return secret;
};

/**
 * Stable identity key for the Aadhaar fields saved from DigiLocker, or null
 * when there isn't enough to identify the person.
 */
export function aadhaarKey(aadhaar = {}) {
  const dob = digits(aadhaar.dob);
  const name = normName(aadhaar.name);
  if (!dob || !name) return null;
  const last4 = digits(aadhaar.maskedAadhaar).slice(-4);
  return crypto
    .createHmac('sha256', KEY_SECRET())
    .update(`${last4}|${dob}|${name}`)
    .digest('hex');
}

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

/**
 * Atomically reserves [aadhaar] for [userId]. Returns { ok, key }; ok is false
 * when another active account already holds it. A row left by a deleted (or
 * vanished) account is taken over.
 */
export async function claimAadhaar(userId, aadhaar) {
  const key = aadhaarKey(aadhaar);
  if (!key) return { ok: true, key: null };

  await KycIdentity.init(); // unique index must exist before relying on it
  try {
    await KycIdentity.create({ aadhaarKey: key, user: userId });
    return { ok: true, key };
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }

  const existing = await KycIdentity.findOne({ aadhaarKey: key }).lean();
  if (!existing) return claimAadhaar(userId, aadhaar); // released meanwhile
  if (String(existing.user) === String(userId)) return { ok: true, key };

  // The row still counts only while its account is active AND Aadhaar
  // verified. A row whose account was deleted, removed, or had its KYC reset
  // (also by hand in the database) is stale. A brand-new row (< 5 min) is
  // kept even if the account isn't marked verified yet: that verification
  // may still be finishing.
  const holder = await User.findById(existing.user).select('status aadhaar').lean();
  const fresh = Date.now() - new Date(existing.updatedAt || existing.createdAt || 0).getTime() < 5 * 60 * 1000;
  const stillHolds = holder && holder.status !== 'deleted' && (holder.aadhaar === true || fresh);
  if (stillHolds) return { ok: false, key };

  // Stale row: take it over (only if still theirs).
  const taken = await KycIdentity.findOneAndUpdate(
    { _id: existing._id, user: existing.user },
    { $set: { user: userId } },
    { new: true },
  );
  return { ok: !!taken, key };
}

/** Frees an Aadhaar reserved by [userId] (all of them when [key] is null). */
export async function releaseAadhaarClaim(userId, key = null) {
  const filter = { user: userId };
  if (key) filter.aadhaarKey = key;
  await KycIdentity.deleteMany(filter);
}
