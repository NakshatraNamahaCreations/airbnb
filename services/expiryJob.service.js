/**
 * In-process expiry job. Sweeps stale `pending_payment` bookings and
 * subscriptions whose `expiresAt` has passed and flips them to `expired`.
 *
 * Runs on `setInterval` every `EXPIRY_JOB_INTERVAL_MIN` minutes (default 5).
 * Disable in this process by setting `EXPIRY_JOB_DISABLED=true` (useful when
 * running this work via an external cron job instead).
 *
 * Idempotent — only updates docs that are still `pending_payment` AND past
 * their `expiresAt`. Safe to run concurrently with the request-time check in
 * /verify (which also flips to `expired` on demand).
 */
import Booking from '../models/booking.model.js';
import Subscription from '../models/subscription.model.js';
import HostEarning from '../models/hostEarning.model.js';
import earnings from './earnings.service.js';
import settingsService from './settings.service.js';
import { apiLogger } from '../utils/logger.js';
import { retryFailedEvents } from '../controllers/webhook.controller.js';

const DEFAULT_INTERVAL_MIN = 5;

const sweepBookings = async () => {
  const result = await Booking.updateMany(
    { status: 'pending_payment', expiresAt: { $lte: new Date() } },
    { $set: { status: 'expired' } },
  );
  return result.modifiedCount || 0;
};

const sweepSubscriptions = async () => {
  const result = await Subscription.updateMany(
    { status: 'pending_payment', expiresAt: { $lte: new Date() } },
    { $set: { status: 'expired' } },
  );
  return result.modifiedCount || 0;
};

/**
 * Stays whose check-out day has passed become 'completed'. (Money is not
 * affected: the host's earning line was set when the booking was confirmed.)
 */
const completeStays = async () => {
  const startOfTodayUtc = new Date();
  startOfTodayUtc.setUTCHours(0, 0, 0, 0);
  const result = await Booking.updateMany(
    { status: { $in: ['confirmed', 'accepted'] }, checkOutDate: { $lt: startOfTodayUtc } },
    { $set: { status: 'completed', completedAt: new Date() } },
  );
  return result.modifiedCount || 0;
};

/**
 * Create the host earning line for any paid booking that is missing one
 * (if recording it failed when the booking was confirmed).
 */
const repairEarnings = async () => {
  const recent = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const candidates = await Booking.find({
    status: { $in: ['confirmed', 'completed'] },
    'pricing.hostPayoutPaise': { $exists: true },
    confirmedAt: { $gte: recent },
  }).select('_id hostId listingId checkInDate pricing').lean();
  if (candidates.length === 0) return 0;

  const have = new Set(
    (await HostEarning.find({ bookingId: { $in: candidates.map((b) => b._id) }, kind: 'booking' })
      .select('bookingId').lean()).map((l) => String(l.bookingId)),
  );
  const settings = await settingsService.get();
  let created = 0;
  for (const b of candidates) {
    if (have.has(String(b._id))) continue;
    if (await earnings.recordBookingEarning(b, settings)) created += 1;
  }
  return created;
};

/**
 * Run one sweep. Returns counts. Catches per-collection errors so a
 * failure in one sweep doesn't skip the other.
 */
const runOnce = async () => {
  let bookings = 0;
  let subscriptions = 0;
  let completed = 0;
  let repaired = 0;
  let webhooks = 0;

  // First, so a payment whose webhook failed is confirmed before its booking
  // would be marked expired (an expired booking can still be confirmed, but
  // this keeps the guest from seeing it expire in between).
  try { webhooks = (await retryFailedEvents()).processed; }
  catch (err) { apiLogger.error('expiryJob: webhook retries failed', { err: err.message }); }

  try { bookings = await sweepBookings(); }
  catch (err) { apiLogger.error('expiryJob: bookings sweep failed', { err: err.message }); }

  try { subscriptions = await sweepSubscriptions(); }
  catch (err) { apiLogger.error('expiryJob: subscriptions sweep failed', { err: err.message }); }

  try { completed = await completeStays(); }
  catch (err) { apiLogger.error('expiryJob: completing stays failed', { err: err.message }); }

  try { repaired = await repairEarnings(); }
  catch (err) { apiLogger.error('expiryJob: repairing earnings failed', { err: err.message }); }

  let released = 0;
  try { released = await earnings.releaseOrphanedLines(); }
  catch (err) { apiLogger.error('expiryJob: releasing unclaimed payout lines failed', { err: err.message }); }
  if (released) apiLogger.warn('expiryJob: gave back earning lines of a payout that was never saved', { lines: released });

  if (bookings || subscriptions || completed || repaired || webhooks || released) {
    apiLogger.info('expiryJob swept', { bookings, subscriptions, completed, repaired, webhooks, released });
  }
  return { bookings, subscriptions, completed, repaired, webhooks, released };
};

let _timer = null;

const start = () => {
  if (process.env.EXPIRY_JOB_DISABLED === 'true') {
    apiLogger.info('expiryJob disabled via EXPIRY_JOB_DISABLED');
    return;
  }
  if (_timer) return; // already running

  const minutes = Math.max(
    1,
    Number.parseInt(process.env.EXPIRY_JOB_INTERVAL_MIN ?? '', 10) || DEFAULT_INTERVAL_MIN,
  );
  const intervalMs = minutes * 60 * 1000;

  // Kick off once shortly after boot, then on the interval.
  setTimeout(() => { runOnce().catch(() => {}); }, 30 * 1000);
  _timer = setInterval(() => { runOnce().catch(() => {}); }, intervalMs);
  _timer.unref?.(); // don't keep the process alive just for this timer

  apiLogger.info(`expiryJob started — every ${minutes} min`);
};

const stop = () => {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
};

export default { start, stop, runOnce };
