/**
 * What hosts are owed, and paying them.
 *
 * A confirmed booking with a stored breakdown creates one earning line for
 * its host. A cancellation updates that line (or, if it was already paid out,
 * adds an adjustment line). An admin then pays everything due to a host in one
 * payout and records the bank reference.
 */
import mongoose from 'mongoose';
import HostEarning from '../models/hostEarning.model.js';
import Payout from '../models/payout.model.js';
import User from '../models/user.model.js';
import { ValidationError, NotFoundError } from '../utils/error.js';

const HOUR_MS = 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * HOUR_MS;

/**
 * When a stay's earning can be paid: the check-in day at the usual check-in
 * time (India time), plus the payout delay.
 */
const payableFromFor = (checkInDate, settings) => {
  const d = new Date(checkInDate);
  const [hh, mm] = String(settings.payout.checkInTimeIst || '12:00').split(':').map(Number);
  const checkInUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm) - IST_OFFSET_MS;
  return new Date(checkInUtc + (settings.payout.delayHoursAfterCheckIn || 0) * HOUR_MS);
};

const hostIdOf = (booking) => booking.hostId;

/** A booking was confirmed: record what its host will be owed. Safe to repeat. */
const recordBookingEarning = async (booking, settings) => {
  const amount = booking.pricing?.hostPayoutPaise;
  if (typeof amount !== 'number' || !hostIdOf(booking)) return null; // bookings from before pricing was stored
  // The unique index stops a duplicate in a race; this check keeps it from
  // depending on the index alone.
  if (await HostEarning.findOne({ bookingId: booking._id, kind: 'booking' })) return null;
  try {
    return await HostEarning.create({
      hostId: hostIdOf(booking),
      bookingId: booking._id,
      listingId: booking.listingId,
      kind: 'booking',
      amountPaise: amount,
      payableFrom: payableFromFor(booking.checkInDate, settings),
      status: amount > 0 ? 'open' : 'void',
    });
  } catch (err) {
    if (err?.code === 11000) return null; // already recorded
    throw err;
  }
};

/**
 * A booking was cancelled: the host is now owed `newAmount` for it in total.
 * Before payout the line is simply changed; after, the difference becomes an
 * adjustment on the host's next payout.
 */
const applyCancellation = async (booking, newAmount) => {
  if (typeof newAmount !== 'number' || !hostIdOf(booking)) return null;

  // Only change the line while it is still open (one atomic step).
  const updated = await HostEarning.findOneAndUpdate(
    { bookingId: booking._id, kind: 'booking', status: { $in: ['open', 'void'] } },
    { $set: { amountPaise: newAmount, status: newAmount > 0 ? 'open' : 'void', note: 'booking cancelled' } },
    { new: true },
  );
  if (updated) return updated;

  const line = await HostEarning.findOne({ bookingId: booking._id, kind: 'booking' });
  if (!line) return null;

  // Already in a payout or paid: settle the difference against later payouts.
  const adjustments = await HostEarning.find({ bookingId: booking._id, kind: 'adjustment' });
  const alreadyOwed = line.amountPaise + adjustments.reduce((sum, a) => sum + a.amountPaise, 0);
  const diff = newAmount - alreadyOwed;
  if (diff === 0) return null;
  return HostEarning.create({
    hostId: line.hostId,
    bookingId: booking._id,
    listingId: line.listingId,
    kind: 'adjustment',
    amountPaise: diff,
    payableFrom: new Date(),
    status: 'open',
    note: diff < 0 ? 'refund after payout' : 'correction after payout',
  });
};

/* -------------------------------------------------------------------------- */
/* balances                                                                   */
/* -------------------------------------------------------------------------- */

const sum = (lines) => lines.reduce((s, l) => s + l.amountPaise, 0);

/** A host's money: due now, coming later, being paid, and paid. */
const summaryFor = async (hostId, now = new Date()) => {
  const lines = await HostEarning.find({ hostId, status: { $in: ['open', 'in_payout', 'paid'] } });
  const open = lines.filter((l) => l.status === 'open');
  const due = open.filter((l) => l.payableFrom <= now);
  return {
    duePaise: sum(due),
    upcomingPaise: sum(open.filter((l) => l.payableFrom > now)),
    inPayoutPaise: sum(lines.filter((l) => l.status === 'in_payout')),
    paidPaise: sum(lines.filter((l) => l.status === 'paid')),
    dueLineCount: due.length,
  };
};

/* -------------------------------------------------------------------------- */
/* payouts                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Pay a host everything due to them now, as one payout.
 *
 * Lines are claimed atomically under a new payout id, so two admins can't pay
 * the same line twice. The Payout itself is written only after the lines are
 * claimed and added up, so it is never saved with a wrong amount. If the
 * server stops in between, the lines point at a payout that doesn't exist;
 * releaseOrphanedLines (run by the scheduled job) gives them back.
 */
const createPayout = async ({ hostId, adminId, note, now = new Date() }) => {
  const host = await User.findById(hostId)
    .select('hostProfile.payoutDetails.holderName hostProfile.payoutDetails.accountLast4 hostProfile.payoutDetails.ifsc hostProfile.payoutDetails.verified')
    .lean();
  if (!host) throw new NotFoundError('Host not found');
  const bank = host.hostProfile?.payoutDetails;
  if (!bank?.accountLast4) throw new ValidationError('NO_BANK_ACCOUNT', 'This host has not added a bank account');
  if (!bank.verified) throw new ValidationError('BANK_NOT_VERIFIED', 'Verify the host\'s bank account before paying them');

  const payoutId = new mongoose.Types.ObjectId();
  await HostEarning.updateMany(
    { hostId, status: 'open', payableFrom: { $lte: now } },
    { $set: { status: 'in_payout', payoutId } },
  );
  const claimed = await HostEarning.find({ payoutId, status: 'in_payout' });
  const amount = sum(claimed);
  const release = () => HostEarning.updateMany(
    { payoutId, status: 'in_payout' },
    { $set: { status: 'open' }, $unset: { payoutId: 1 } },
  );

  if (claimed.length === 0 || amount <= 0) {
    // Nothing due, or refunds outweigh earnings: leave everything for later.
    await release();
    throw new ValidationError(
      'NOTHING_TO_PAY',
      claimed.length === 0 ? 'Nothing is due to this host yet' : 'Refunds outweigh earnings: nothing is due to this host yet',
    );
  }

  // If this throws, the payout may still have been written (the reply was
  // lost), so the lines are not given back here: releaseOrphanedLines does
  // that later, and only if no payout with this id exists.
  return Payout.create({
    _id: payoutId,
    hostId,
    amountPaise: amount,
    lineCount: claimed.length,
    status: 'pending',
    bank: { holderName: bank.holderName, accountLast4: bank.accountLast4, ifsc: bank.ifsc },
    note: note || '',
    createdByAdminId: adminId,
  });
};

/** Lines older than this, claimed by a payout that was never saved, are given back. */
const ORPHAN_AFTER_MS = 10 * 60 * 1000;

/**
 * Give back lines claimed by a payout that was never saved (the server
 * stopped part-way through createPayout). Only payout ids older than
 * ORPHAN_AFTER_MS are touched (an ObjectId records when it was made), so a
 * payout being created right now is left alone. Returns how many lines.
 */
const releaseOrphanedLines = async (now = new Date()) => {
  const lines = await HostEarning.find({ status: 'in_payout' }).select('payoutId').lean();
  const ids = [...new Set(lines.map((l) => String(l.payoutId || '')))];
  let released = 0;
  for (const id of ids) {
    const old = !id || now.getTime() - new mongoose.Types.ObjectId(id).getTimestamp().getTime() > ORPHAN_AFTER_MS;
    if (!old || (id && await Payout.findById(id).select('_id').lean())) continue;
    const res = await HostEarning.updateMany(
      { status: 'in_payout', payoutId: id ? new mongoose.Types.ObjectId(id) : { $exists: false } },
      { $set: { status: 'open' }, $unset: { payoutId: 1 } },
    );
    released += res.modifiedCount || 0;
  }
  return released;
};

/** The transfer was made: record the bank reference. */
const markPaid = async ({ payoutId, adminId, reference, paidAt = new Date() }) => {
  const ref = String(reference || '').trim();
  if (!ref) throw new ValidationError('VALIDATION', 'Enter the bank transfer reference (UTR)');
  const payout = await Payout.findOneAndUpdate(
    { _id: payoutId, status: 'pending' },
    { $set: { status: 'paid', reference: ref, paidAt, paidByAdminId: adminId } },
    { new: true },
  );
  if (!payout) throw new ValidationError('NOT_PENDING', 'Only a pending payout can be marked paid');
  await HostEarning.updateMany({ payoutId, status: 'in_payout' }, { $set: { status: 'paid' } });
  return payout;
};

/** The transfer won't be made: its lines go back to being due. */
const cancelPayout = async ({ payoutId, adminId, reason }) => {
  const payout = await Payout.findOneAndUpdate(
    { _id: payoutId, status: 'pending' },
    { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledByAdminId: adminId, note: reason || '' } },
    { new: true },
  );
  if (!payout) throw new ValidationError('NOT_PENDING', 'Only a pending payout can be cancelled');
  await HostEarning.updateMany(
    { payoutId, status: 'in_payout' },
    { $set: { status: 'open' }, $unset: { payoutId: 1 } },
  );
  return payout;
};

export default {
  payableFromFor,
  recordBookingEarning,
  applyCancellation,
  summaryFor,
  createPayout,
  releaseOrphanedLines,
  markPaid,
  cancelPayout,
};
