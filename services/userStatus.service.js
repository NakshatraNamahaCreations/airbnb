import User from '../models/user.model.js';
import KycIdentity from '../models/kycIdentity.model.js';

/**
 * Account status rules (active / suspended / deleted):
 * - only active users may log in or call authenticated APIs;
 * - suspending or deleting bumps `tokenVersion`, which revokes every token
 *   issued before (see authenticate middleware);
 * - deleting frees the phone and email so the same person can register again,
 *   while active and suspended accounts keep blocking duplicates.
 */

const TOMBSTONE_PREFIX = 'deleted_';

const isTombstoned = (value) => typeof value === 'string' && value.startsWith(TOMBSTONE_PREFIX);

// Unique per user, so it never collides with a real value or another tombstone.
const tombstone = (userId, value) => `${TOMBSTONE_PREFIX}${userId}_${value}`;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Soft-delete a user: status → deleted, sessions revoked, phone/email released.
 * Returns the updated user, or null if not found. Safe to call twice.
 */
const markUserDeleted = async (userId, { by }) => {
  const user = await User.findById(userId).select('phone email status deletedPhone deletedEmail').lean();
  if (!user) return null;

  // `by` is unknown when releasing an account deleted before this existed;
  // leave deletedBy/deletedAt empty then rather than guess.
  // Deleting also wipes all Aadhaar / PAN / face verification data, so a
  // fresh registration starts KYC from scratch.
  const $set = {
    status: 'deleted',
    aadhaar: false,
    face: false,
    faceUrl: '',
    faceMatchPercent: 0,
    meonKyc: { status: 'not_started' },
  };
  if (by) {
    $set.deletedBy = by;
    $set.deletedAt = new Date();
  }
  const $unset = { suspendedAt: '', suspensionReason: '', faceTxnId: '', faceStartedAt: '' };

  if (user.phone && !isTombstoned(user.phone)) {
    $set.deletedPhone = user.phone;
    $set.phone = tombstone(user._id, user.phone);
  }
  if (user.email && !isTombstoned(user.email)) {
    $set.deletedEmail = user.email;
    $set.email = tombstone(user._id, user.email);
  }

  const updated = await User.findByIdAndUpdate(
    userId,
    { $set, $unset, $inc: { tokenVersion: 1 } },
    { new: true },
  );
  // Deleting also releases the account's verified Aadhaar, so the same
  // person can verify a fresh registration (one Aadhaar = one active account).
  await KycIdentity.deleteMany({ user: userId });
  return updated;
};

/** Suspend a user and revoke their sessions. */
const markUserSuspended = (userId, reason) =>
  User.findByIdAndUpdate(
    userId,
    {
      $set: { status: 'suspended', suspendedAt: new Date(), suspensionReason: reason || '' },
      $inc: { tokenVersion: 1 },
    },
    { new: true },
  );

/**
 * Accounts deleted before identifiers were released still hold their real
 * phone/email. Release them on demand so they never block a new signup.
 */
const releaseIfDeleted = async (user) => {
  if (user?.status !== 'deleted') return false;
  if (isTombstoned(user.phone) && (!user.email || isTombstoned(user.email))) return false;
  await markUserDeleted(user._id, { by: user.deletedBy });
  return true;
};

/**
 * Find the account (other than `excludeId`) that currently owns `email`,
 * case-insensitively. Legacy deleted owners are released and ignored.
 */
const findEmailOwner = async (email, excludeId) => {
  if (!email) return null;
  const filter = { email: new RegExp(`^${escapeRegex(String(email).trim())}$`, 'i') };
  if (excludeId) filter._id = { $ne: excludeId };
  const owner = await User.findOne(filter).lean();
  if (!owner) return null;
  if (await releaseIfDeleted(owner)) return null;
  return owner;
};

export { markUserDeleted, markUserSuspended, releaseIfDeleted, findEmailOwner, isTombstoned };
