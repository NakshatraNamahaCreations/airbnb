import crypto from 'crypto';
import { apiLogger } from '../utils/logger.js';
import { verifyWebhookSignature } from '../utils/signature.js';
import { getWebhookSecret } from '../config/razorpay.js';

import PaymentEvent from '../models/paymentEvent.model.js';
import Booking from '../models/booking.model.js';
import Subscription from '../models/subscription.model.js';
import Payment from '../models/payment.model.js';
import bookingLifecycle from '../services/bookingLifecycle.service.js';
import hostPlan from '../services/hostPlan.service.js';
import razorpayService from '../services/razorpay.service.js';

/**
 * POST /api/v1/payments/razorpay/webhook
 *
 * NOTE: this route is mounted with express.raw() so `req.body` is a Buffer.
 * Do not assume it's been JSON-parsed.
 */
const razorpayWebhook = async (req, res) => {
  const rawBody = req.body; // Buffer
  const signature = req.get('x-razorpay-signature');
  const eventIdHeader = req.get('x-razorpay-event-id');

  // 1. Verify signature against the raw body
  let ok = false;
  try {
    ok = verifyWebhookSignature({
      rawBody,
      signature,
      secret: getWebhookSecret(),
    });
  } catch (err) {
    apiLogger.error('webhook secret missing', { err: err.message });
    return res.status(500).json({ ok: false });
  }
  if (!ok) {
    apiLogger.warn('razorpay webhook signature mismatch', { hasSignature: Boolean(signature) });
    return res.status(400).json({ ok: false, message: 'invalid signature' });
  }

  // 2. Parse
  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ ok: false, message: 'invalid json' });
  }

  const eventType = body.event;
  const payload = body.payload || {};
  const eventId =
    eventIdHeader ||
    // fall back to a deterministic id so duplicates of the same physical event still dedupe
    crypto
      .createHash('sha256')
      .update(
        `${eventType}|${payload?.payment?.entity?.id || ''}|${payload?.refund?.entity?.id || ''}|${body.created_at || ''}`,
      )
      .digest('hex');

  // 3. Idempotency — insert event row; on duplicate key, we've seen it before
  let eventRow;
  try {
    eventRow = await PaymentEvent.create({ eventId, eventType, payload: body });
  } catch (err) {
    if (err?.code === 11000) {
      apiLogger.info('webhook duplicate, skipping', { eventId, eventType });
      return res.status(200).json({ ok: true, duplicate: true });
    }
    apiLogger.error('webhook persist failed', { err: err.message });
    return res.status(500).json({ ok: false });
  }

  // 4. Respond fast; do the work after. A failure is retried by the expiry job
  //    (retryFailedEvents), because Razorpay won't resend an event we accepted.
  res.status(200).json({ ok: true });

  // 5. The response is already flushed.
  await processEventRow(eventRow);
};

/* -------------------------------------------------------------------------- */
/* processing and retries                                                     */
/* -------------------------------------------------------------------------- */

// Retry after roughly 1, 2, 5, 10, 20 and 30 minutes, then every 60 minutes
// until about a day has passed. The job runs every few minutes, so these are
// "no earlier than" times.
const RETRY_MINUTES = [1, 2, 5, 10, 20, 30];
const MAX_ATTEMPTS = 30;
const retryDelayMs = (attempts) => (RETRY_MINUTES[attempts - 1] ?? 60) * 60 * 1000;

/**
 * Run one stored event and record the outcome. On failure the event gets a
 * `nextAttemptAt`; after MAX_ATTEMPTS it is left failed for a person to look at.
 */
const processEventRow = async (eventRow) => {
  const { eventId, eventType } = eventRow;
  eventRow.attempts = (eventRow.attempts || 0) + 1;
  try {
    await handleEvent(eventType, eventRow.payload?.payload || {});
    eventRow.status = 'processed';
    eventRow.processedAt = new Date();
    eventRow.error = undefined;
    eventRow.nextAttemptAt = undefined;
    await eventRow.save();
    return true;
  } catch (err) {
    const giveUp = eventRow.attempts >= MAX_ATTEMPTS;
    eventRow.status = 'failed';
    eventRow.error = err.message;
    eventRow.nextAttemptAt = giveUp ? undefined : new Date(Date.now() + retryDelayMs(eventRow.attempts));
    await eventRow.save();
    const log = giveUp ? apiLogger.error : apiLogger.warn;
    log.call(apiLogger, giveUp ? 'webhook event failed for good, needs attention' : 'webhook event failed, will retry', {
      eventId, eventType, attempts: eventRow.attempts, err: err.message,
    });
    return false;
  }
};

/**
 * Re-run failed events that are due, and events stuck half-way (the server
 * stopped while handling them). Called by the expiry job before it expires
 * unpaid bookings. Safe to repeat: every handler is idempotent.
 */
const retryFailedEvents = async ({ limit = 50 } = {}) => {
  const now = new Date();
  const stuckBefore = new Date(now.getTime() - 10 * 60 * 1000);
  const rows = await PaymentEvent.find({
    $or: [
      { status: 'failed', nextAttemptAt: { $lte: now } },
      { status: 'received', createdAt: { $lte: stuckBefore } },
    ],
  }).sort({ createdAt: 1 }).limit(limit);
  let processed = 0;
  for (const row of rows) {
    if (await processEventRow(row)) processed += 1;
  }
  return { tried: rows.length, processed };
};

/* -------------------------------------------------------------------------- */
/* event handlers                                                             */
/* -------------------------------------------------------------------------- */

const handleEvent = async (eventType, payload) => {
  switch (eventType) {
    case 'payment.captured':
      return handlePaymentCaptured(payload);
    case 'payment.failed':
      return handlePaymentFailed(payload);
    case 'refund.created':
    case 'refund.processed':
      return handleRefundProcessed(payload);
    case 'refund.failed':
      return handleRefundFailed(payload);
    default:
      apiLogger.info('webhook event ignored', { eventType });
      return;
  }
};

/*
 * The event body is never trusted on its own. A valid signature only proves
 * the sender knows the webhook secret, so every event is checked against
 * Razorpay with our API key before it changes anything, and Razorpay's own
 * values (amount, status) are used instead of the event's.
 */

/**
 * Razorpay's answer for an id it doesn't have. The Razorpay library rejects
 * with `{ statusCode, error: { code, description } }`; for an unknown id that
 * is 400 BAD_REQUEST_ERROR "The id provided does not exist". A network error
 * has no statusCode and is NOT treated as "unknown".
 */
const isUnknownId = (err) =>
  err?.statusCode === 404
  || (err?.statusCode === 400 && /does not exist|not found/i.test(err?.error?.description || ''));

/**
 * Ask Razorpay for something. Returns null when Razorpay says it doesn't
 * exist (the event is ignored); throws when Razorpay can't be reached or
 * answers anything else, so the event is retried later instead of being
 * acted on blindly.
 */
const askRazorpay = async (what, lookup) => {
  const waits = [0, 1000, 3000];
  let last;
  for (const wait of waits) {
    if (wait) await new Promise((resolve) => { setTimeout(resolve, wait); });
    try {
      return await lookup();
    } catch (err) {
      if (isUnknownId(err)) {
        apiLogger.warn('webhook: unknown to Razorpay, ignored', { what });
        return null;
      }
      last = err;
    }
  }
  const text = last?.error?.description || last?.message || 'unknown error';
  throw new Error(`could not check ${what} with Razorpay (${last?.statusCode || 'no response'}): ${text}`);
};

/** The real payment, or null when it isn't in `status` for that order. */
const realPayment = async (razorpayPaymentId, razorpayOrderId, status) => {
  if (!razorpayPaymentId || !razorpayOrderId) return null;
  const real = await askRazorpay(`payment ${razorpayPaymentId}`, () => razorpayService.fetchPayment(razorpayPaymentId));
  if (!real || real.order_id !== razorpayOrderId || real.status !== status) {
    apiLogger.warn('webhook payment event does not match Razorpay, ignored', {
      razorpayPaymentId, razorpayOrderId, expectedStatus: status, realOrderId: real?.order_id, realStatus: real?.status,
    });
    return null;
  }
  return real;
};

/** The real refund, or null when it doesn't belong to that payment. */
const realRefund = async (razorpayPaymentId, refundId) => {
  if (!razorpayPaymentId || !refundId) return null;
  const real = await askRazorpay(`refund ${refundId}`, () => razorpayService.fetchRefund(razorpayPaymentId, refundId));
  if (!real || real.id !== refundId || real.payment_id !== razorpayPaymentId) {
    apiLogger.warn('webhook refund event does not match Razorpay, ignored', { razorpayPaymentId, refundId });
    return null;
  }
  return real;
};

const handlePaymentCaptured = async (payload) => {
  const p = payload?.payment?.entity;
  if (!p) return;
  const { id: razorpayPaymentId, order_id: razorpayOrderId } = p;

  const real = await realPayment(razorpayPaymentId, razorpayOrderId, 'captured');
  if (!real) return;
  // Razorpay's own amount, not the one in the event.
  const { amount } = real;

  // Try to match a booking by order id
  const booking = await Booking.findOne({ razorpayOrderId });
  if (booking) {
    if (Number(amount) !== Number(booking.amountPaise)) {
      apiLogger.warn('webhook payment.captured amount mismatch', {
        bookingId: String(booking._id), razorpayPaymentId, amount, expected: booking.amountPaise,
      });
      return;
    }
    // Same path as the app's /verify: re-checks the dates and, when someone
    // else already holds them, refunds this payment in full.
    const result = await bookingLifecycle.confirmPaidBooking({
      bookingId: booking._id,
      razorpayOrderId,
      razorpayPaymentId,
    });
    apiLogger.info('webhook payment.captured handled', {
      bookingId: String(booking._id), outcome: result.outcome,
    });
    return;
  }

  // Otherwise try a subscription
  const sub = await Subscription.findOne({ razorpayOrderId });
  if (sub) {
    if (Number(amount) !== Number(sub.amountPaise)) {
      apiLogger.warn('webhook payment.captured subscription amount mismatch', {
        subscriptionId: String(sub._id), razorpayPaymentId, amount, expected: sub.amountPaise,
      });
      return;
    }
    // Same path as the app's /verify: length comes from the plan copied onto
    // the row, and an existing plan is extended, not overwritten.
    const result = await hostPlan.activatePaid({
      subscriptionId: sub._id,
      razorpayOrderId,
      razorpayPaymentId,
    });
    apiLogger.info('webhook payment.captured subscription handled', {
      subscriptionId: String(sub._id), outcome: result.outcome,
    });
  }
};

const handlePaymentFailed = async (payload) => {
  const p = payload?.payment?.entity;
  if (!p) return;
  const { id: razorpayPaymentId, order_id: razorpayOrderId, error_description } = p;

  if (!(await realPayment(razorpayPaymentId, razorpayOrderId, 'failed'))) return;

  const booking = await Booking.findOne({ razorpayOrderId });
  if (booking && ['pending_payment'].includes(booking.status)) {
    booking.status = 'failed';
    await booking.save();
  }
  const sub = await Subscription.findOne({ razorpayOrderId });
  if (sub && sub.status === 'pending_payment') {
    sub.status = 'failed';
    await sub.save();
  }
  await Payment.findOneAndUpdate(
    { razorpayPaymentId },
    {
      $set: {
        status: 'failed',
        provider: 'razorpay',
        razorpayOrderId,
        razorpayPaymentId,
        failureReason: error_description || 'unknown',
      },
    },
    { upsert: true, new: true },
  );
};

const handleRefundProcessed = async (payload) => {
  const r = payload?.refund?.entity;
  if (!r) return;
  const real = await realRefund(r.payment_id, r.id);
  if (!real) return;
  // Razorpay's own amount and status, not the event's.
  const { id: refundId, payment_id: razorpayPaymentId, amount, status } = real;
  const notes = real.notes || r.notes;

  // Refunds started from our own API are already recorded; one started in the
  // Razorpay dashboard is recorded here. Either way it is counted once.
  const isNew = await bookingLifecycle.recordRefundOnPayment({
    razorpayPaymentId,
    refundId,
    amountPaise: amount,
    reason: notes?.reason || '',
    status,
  });
  if (!isNew) {
    await Payment.findOneAndUpdate(
      { razorpayPaymentId, 'refunds.refundId': refundId },
      { $set: { 'refunds.$.status': status } },
    );
  }

  // A host-plan payment refunded from the Razorpay dashboard: same rules as
  // an admin refund (a full refund ends that plan period).
  const paid = await Payment.findOne({ razorpayPaymentId }).lean();
  if (paid?.meta?.kind === 'subscription' && paid.meta.subscriptionId) {
    await hostPlan.applyRefund({ subscriptionId: paid.meta.subscriptionId, totalRefundedPaise: paid.refundedAmount || 0 });
    return;
  }

  // Mirror onto booking. The Payment record is the single total of refunds.
  const booking = await Booking.findOne({ razorpayPaymentId });
  if (booking) {
    await Booking.updateOne({ _id: booking._id }, { $set: { refundStatus: status, razorpayRefundId: refundId } });
    // A refund we didn't start (e.g. from the Razorpay dashboard) also changes
    // what the host is owed. Ours were already settled when we made them.
    if (isNew) await bookingLifecycle.resettleAfterRefund(booking._id);
    else {
      const payment = await Payment.findOne({ razorpayPaymentId }).lean();
      if (payment) await Booking.updateOne({ _id: booking._id }, { $set: { refundAmountPaise: payment.refundedAmount || 0 } });
    }
  }
};

const handleRefundFailed = async (payload) => {
  const r = payload?.refund?.entity;
  if (!r) return;
  const real = await realRefund(r.payment_id, r.id);
  if (!real || real.status !== 'failed') {
    if (real) apiLogger.warn('webhook refund.failed but Razorpay says otherwise, ignored', { refundId: r.id, realStatus: real.status });
    return;
  }
  await Payment.findOneAndUpdate(
    { 'refunds.refundId': r.id },
    { $set: { 'refunds.$.status': 'failed' } },
  );
  const booking = await Booking.findOne({ razorpayRefundId: r.id });
  if (booking) {
    booking.refundStatus = 'failed';
    await booking.save();
  }
};

export { razorpayWebhook, retryFailedEvents };
