import Booking from '../models/booking.model.js';
import BookingNight from '../models/bookingNight.model.js';
import { apiLogger } from '../utils/logger.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Booking statuses that hold their dates. */
const HOLDING_STATUSES = ['confirmed', 'accepted'];

const utcMidnight = (d) => {
  const x = new Date(d);
  return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()));
};

/** Nights slept: check-in day up to, but not including, check-out day. */
const nightsOf = (checkInDate, checkOutDate) => {
  const out = [];
  const end = utcMidnight(checkOutDate).getTime();
  for (let t = utcMidnight(checkInDate).getTime(); t < end; t += DAY_MS) {
    out.push(new Date(t));
  }
  return out;
};

/**
 * Is there another date-holding booking overlapping this range?
 * Covers bookings confirmed before night rows existed.
 */
const hasOverlap = async ({ listingId, checkInDate, checkOutDate, excludeBookingId }) => {
  const filter = {
    listingId,
    status: { $in: HOLDING_STATUSES },
    checkInDate: { $lt: checkOutDate },
    checkOutDate: { $gt: checkInDate },
  };
  if (excludeBookingId) filter._id = { $ne: excludeBookingId };
  return (await Booking.countDocuments(filter)) > 0;
};

/**
 * Take every night of the booking. Returns true when the booking now holds
 * all of them (including when it already did), false when another booking
 * holds any of them. Never leaves a partial claim behind.
 */
const claimNights = async (booking) => {
  const nights = nightsOf(booking.checkInDate, booking.checkOutDate);
  if (nights.length === 0) return false;

  // A duplicate-key error means someone wrote a night between our read and our
  // write. That can be another booking (we lose) or a second request for this
  // same booking, e.g. the app and the webhook confirming one payment together
  // (we already hold it). So look again rather than assume.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const existing = await BookingNight.find({
      listingId: booking.listingId,
      night: { $in: nights },
    }).lean();

    if (existing.some((n) => String(n.bookingId) !== String(booking._id))) {
      await BookingNight.deleteMany({ bookingId: booking._id });
      return false;
    }

    const held = new Set(existing.map((n) => n.night.getTime()));
    const missing = nights.filter((n) => !held.has(n.getTime()));
    if (missing.length === 0) return true;

    try {
      await BookingNight.insertMany(
        missing.map((night) => ({ listingId: booking.listingId, night, bookingId: booking._id })),
        { ordered: false },
      );
      return true;
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }

  await BookingNight.deleteMany({ bookingId: booking._id });
  return false;
};

const releaseNights = async (bookingId) => {
  await BookingNight.deleteMany({ bookingId });
};

/**
 * Create night rows for date-holding bookings that don't have them yet
 * (bookings confirmed before this guard existed). Safe to run repeatedly.
 */
const backfillNights = async () => {
  const today = utcMidnight(new Date());
  const bookings = await Booking.find({
    status: { $in: HOLDING_STATUSES },
    checkOutDate: { $gt: today },
  }).select('listingId checkInDate checkOutDate').lean();

  let conflicts = 0;
  for (const b of bookings) {
    const ok = await claimNights(b);
    if (!ok) {
      conflicts += 1;
      apiLogger.warn('availability backfill: booking overlaps another confirmed booking', {
        bookingId: String(b._id),
        listingId: String(b.listingId),
      });
    }
  }
  return { checked: bookings.length, conflicts };
};

export default { HOLDING_STATUSES, nightsOf, hasOverlap, claimNights, releaseNights, backfillNights };
