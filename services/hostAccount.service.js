/**
 * What happens to a host's listings and bookings when the host is suspended,
 * deleted or reactivated.
 *
 * - Their listings get `hostInactive` ('suspended' | 'deleted' | 'missing'),
 *   which every guest-facing query excludes (listingVisibility.rules). The
 *   listing's own status is left alone, so reactivating restores exactly what
 *   suspension hid.
 * - Upcoming paid bookings (check-in after today) are kept or cancelled with a
 *   full refund, as the admin chooses at the time. Stays already in progress
 *   are always kept: the guest is there.
 * - Money already earned stays owed: earnings and bank details are untouched.
 */
import mongoose from 'mongoose';
import Listing from '../models/listing.model.js';
import Booking from '../models/booking.model.js';
import HostEarning from '../models/hostEarning.model.js';
import bookingLifecycle from './bookingLifecycle.service.js';
import { apiLogger } from '../utils/logger.js';

const IST_MS = 330 * 60 * 1000;
const PAID = ['confirmed', 'accepted'];

/** India's calendar day today, as UTC midnight (how stay dates are stored). */
const todayUtc = (now = Date.now()) => {
  const d = new Date(now + IST_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

const listingIdsOf = (hostId) => Listing.find({ hostId }).distinct('_id');

/**
 * What suspending or deleting this host would touch.
 *   liveListings       listings guests can see now
 *   upcoming           paid bookings whose stay hasn't started (check-in after today)
 *   inProgress         paid bookings with the guest staying now (always kept)
 *   upcomingPaidPaise  what guests paid for the upcoming ones (refunded if cancelled)
 *   owedPaise          earnings not yet paid out to the host (always kept)
 */
const impact = async (hostId) => {
  const today = todayUtc();
  const ids = await listingIdsOf(hostId);
  const [liveListings, upcoming, inProgress, owed] = await Promise.all([
    Listing.countDocuments({ hostId, status: { $in: ['active', 'approved'] }, hostInactive: null }),
    Booking.find({ listingId: { $in: ids }, status: { $in: PAID }, checkInDate: { $gt: today } })
      .select('_id amountPaise refundAmountPaise checkInDate').lean(),
    Booking.countDocuments({ listingId: { $in: ids }, status: { $in: PAID }, checkInDate: { $lte: today }, checkOutDate: { $gt: today } }),
    HostEarning.aggregate([
      // Aggregations don't cast: the id must be an ObjectId here.
      { $match: { hostId: new mongoose.Types.ObjectId(String(hostId)), status: { $in: ['open', 'in_payout'] } } },
      { $group: { _id: null, total: { $sum: '$amountPaise' } } },
    ]),
  ]);
  return {
    liveListings,
    listings: ids.length,
    upcoming: upcoming.length,
    upcomingPaidPaise: upcoming.reduce((s, b) => s + Math.max(0, (b.amountPaise || 0) - (b.refundAmountPaise || 0)), 0),
    inProgress,
    owedPaise: owed[0]?.total || 0,
  };
};

/** Hide all of this host's listings from guests. */
const hideListings = async (hostId, reason) => {
  const r = await Listing.updateMany({ hostId }, { $set: { hostInactive: reason } });
  return r.modifiedCount || 0;
};

/** Show again the listings hidden because the host was suspended (not deleted). */
const showListings = async (hostId) => {
  const r = await Listing.updateMany({ hostId, hostInactive: 'suspended' }, { $unset: { hostInactive: '' } });
  return r.modifiedCount || 0;
};

/**
 * Cancel every upcoming paid booking of this host with a full refund.
 * Each booking is cancelled on its own; one failure doesn't stop the rest.
 * Returns { cancelled, failed: [{ bookingId, error }] }.
 */
const cancelUpcoming = async (hostId, { adminId, reason }) => {
  const today = todayUtc();
  const ids = await listingIdsOf(hostId);
  const bookings = await Booking.find({ listingId: { $in: ids }, status: { $in: PAID }, checkInDate: { $gt: today } })
    .select('_id').lean();
  let cancelled = 0;
  const failed = [];
  for (const b of bookings) {
    try {
      await bookingLifecycle.cancelBooking({
        bookingId: b._id,
        by: 'admin',
        adminId,
        reason: reason || 'Host account closed',
        refundMode: 'full',
      });
      cancelled += 1;
    } catch (err) {
      failed.push({ bookingId: String(b._id), error: err?.message || 'cancel failed' });
      apiLogger.error('host closure: booking could not be cancelled, needs attention', {
        hostId: String(hostId), bookingId: String(b._id), err: err?.message,
      });
    }
  }
  return { cancelled, failed };
};

/** True when the host has a paid stay upcoming or in progress (blocks self-deletion). */
const hasActiveStays = async (hostId) => {
  const today = todayUtc();
  const ids = await listingIdsOf(hostId);
  if (!ids.length) return false;
  return !!(await Booking.exists({ listingId: { $in: ids }, status: { $in: PAID }, checkOutDate: { $gt: today } }));
};

export default { impact, hideListings, showListings, cancelUpcoming, hasActiveStays, todayUtc };
