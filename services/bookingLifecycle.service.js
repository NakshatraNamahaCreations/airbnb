/**
 * The two money-moving transitions of a booking, shared by every caller:
 *
 *   confirmPaidBooking  — a captured payment arrived (app /verify or webhook)
 *   cancelBooking       — guest or admin cancels, with the refund
 *
 * Both claim the booking with a single conditional update before touching
 * Razorpay, so two requests arriving together can never confirm the same
 * dates twice or send the same refund twice.
 */
import Booking from '../models/booking.model.js';
import Payment from '../models/payment.model.js';
import razorpayService from './razorpay.service.js';
import paymentRefunds from './paymentRefunds.service.js';
import refundPolicyService from './refundPolicy.service.js';
import availability from './availability.service.js';
import pricingService from './pricing.service.js';
import earnings from './earnings.service.js';
import settingsService from './settings.service.js';
import invoiceNumber from './invoiceNumber.service.js';
import { apiLogger } from '../utils/logger.js';
import { NotFoundError, ValidationError } from '../utils/error.js';

/**
 * A captured payment can confirm a booking from any of these states.
 * `failed` and `expired` are included on purpose: a guest can fail one
 * attempt and succeed on the next inside the same checkout, or pay just after
 * the payment window closed. They have paid, so they get the booking (or,
 * when the dates are gone, their money back).
 */
const CONFIRMABLE = ['pending_payment', 'failed', 'expired'];

/* -------------------------------------------------------------------------- */
/* Payment record helpers                                                     */
/* -------------------------------------------------------------------------- */

const recordCapturedPayment = async ({ booking, razorpayOrderId, razorpayPaymentId, razorpaySignature }) => {
  const set = {
    userId: booking.guestId,
    bookingId: booking._id,
    amount: booking.amountPaise,
    currency: booking.currency,
    status: 'captured',
    provider: 'razorpay',
    razorpayOrderId,
    razorpayPaymentId,
  };
  if (razorpaySignature) set.razorpaySignature = razorpaySignature;

  await Payment.findOneAndUpdate(
    { razorpayPaymentId },
    { $set: set, $setOnInsert: { capturedAt: new Date() } },
    { upsert: true, new: true },
  );
};

/**
 * Add a refund to the Payment record. When this refund id is already
 * recorded only its status is updated, so it is safe to call from both the
 * API path and the webhook. Returns true when the refund was newly recorded.
 */
const recordRefundOnPayment = async ({ razorpayPaymentId, refundId, amountPaise, reason, status, adminId, bearer, createdAt }) => {
  const out = await paymentRefunds.applyRefund({ razorpayPaymentId, refundId, amountPaise, reason, status, adminId, bearer, createdAt });
  return Boolean(out?.isNew);
};

/* -------------------------------------------------------------------------- */
/* Confirm                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Confirm a booking whose payment Razorpay has captured. The caller must have
 * already checked that the payment belongs to this booking's order and that
 * its amount equals `booking.amountPaise`.
 *
 * @param {{ bookingId: *, razorpayOrderId: string, razorpayPaymentId: string, razorpaySignature?: string }} p
 * @returns {Promise<{ outcome: 'confirmed'|'already_confirmed'|'dates_taken_refunded'|'dates_taken_refund_failed'|'not_confirmable', booking: object }>}
 */
const confirmPaidBooking = async ({ bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) => {
  const booking = await Booking.findById(bookingId);
  if (!booking) throw new NotFoundError('Booking not found');

  if (booking.status === 'confirmed') {
    return { outcome: 'already_confirmed', booking };
  }
  if (!CONFIRMABLE.includes(booking.status)) {
    return { outcome: 'not_confirmable', booking };
  }

  const free =
    !(await availability.hasOverlap({
      listingId: booking.listingId,
      checkInDate: booking.checkInDate,
      checkOutDate: booking.checkOutDate,
      excludeBookingId: booking._id,
    })) && (await availability.claimNights(booking));

  if (!free) {
    return refundForTakenDates({ booking, razorpayOrderId, razorpayPaymentId, razorpaySignature });
  }

  const set = {
    status: 'confirmed',
    razorpayPaymentId,
    confirmedAt: new Date(),
  };
  if (razorpaySignature) set.razorpaySignature = razorpaySignature;

  const confirmed = await Booking.findOneAndUpdate(
    { _id: booking._id, status: { $in: CONFIRMABLE } },
    { $set: set, $unset: { expiresAt: 1 } },
    { new: true },
  );

  if (!confirmed) {
    // Another request (the webhook, or a second /verify) got there first.
    const current = await Booking.findById(booking._id);
    if (current?.status === 'confirmed') return { outcome: 'already_confirmed', booking: current };
    await availability.releaseNights(booking._id);
    return { outcome: 'not_confirmable', booking: current };
  }

  await recordCapturedPayment({ booking: confirmed, razorpayOrderId, razorpayPaymentId, razorpaySignature });
  await recordEarningSafely(confirmed);
  await assignInvoiceNumbers(confirmed);
  return { outcome: 'confirmed', booking: confirmed };
};

/**
 * Record what the host is owed. A failure here must not undo a confirmed,
 * paid booking: the scheduled job (expiryJob) creates any line that is missing.
 */
const recordEarningSafely = async (booking) => {
  try {
    await earnings.recordBookingEarning(booking, await settingsService.get());
  } catch (err) {
    apiLogger.error('host earning not recorded; the scheduled job will retry', {
      bookingId: String(booking._id), err: err.message,
    });
  }
};

/**
 * Number the tax invoices of a confirmed booking (only while tax is on):
 * the stay to the guest when the platform owes its GST, and the commission
 * to the host. Never blocks the booking; a failure is logged.
 */
const assignInvoiceNumbers = async (booking) => {
  const p = booking.pricing;
  if (!p || p.gstLiability === 'none' || p.gstLiability === undefined) return;
  try {
    const at = booking.confirmedAt || new Date();
    const set = {};
    if (p.gstLiability === 'platform' && !booking.invoices?.stay) set['invoices.stay'] = await invoiceNumber.next('STY', at);
    if ((p.commissionPaise || 0) > 0 && !booking.invoices?.commission) set['invoices.commission'] = await invoiceNumber.next('COM', at);
    if (Object.keys(set).length) await Booking.updateOne({ _id: booking._id }, { $set: set });
  } catch (err) {
    apiLogger.error('booking invoice numbers not assigned', { bookingId: String(booking._id), err: err.message });
  }
};

/**
 * Credit notes after a refund, one per invoice it reduces, each with its own
 * number:
 *   stay        the guest's refund, against the stay invoice
 *   commission  the commission the host no longer pays, against the
 *               commission invoice
 * Both cover whatever isn't credited yet, so calling this again adds nothing,
 * and a refund sent again after a failure doesn't get a second note. Reads the
 * booking's refund total and settlement, so call it after those are saved.
 * Never blocks the refund; a failure is logged.
 */
const assignCreditNotes = async (bookingId, at = new Date()) => {
  try {
    const booking = await Booking.findById(bookingId);
    const inv = booking?.invoices;
    const p = booking?.pricing;
    if (!p || (!inv?.stay && !inv?.commission)) return;
    const notes = [...(inv.creditNotes || [])];

    if (inv.stay && p.guestTotalPaise > 0) {
      const credited = notes.filter((n) => n.for === 'stay').reduce((sum, n) => sum + (n.refundPaise || 0), 0);
      const newly = Math.min(booking.refundAmountPaise || 0, p.guestTotalPaise) - credited;
      if (newly > 0) {
        const taxable = Math.round((newly * p.subtotalPaise) / p.guestTotalPaise);
        notes.push({
          number: await invoiceNumber.next('CRN', at),
          for: 'stay',
          refundPaise: newly,
          taxablePaise: taxable,
          gstPaise: newly - taxable,
          issuedAt: at,
        });
      }
    }

    const s = p.settlement;
    if (inv.commission && s) {
      const credited = notes.filter((n) => n.for === 'commission');
      const creditedTaxable = credited.reduce((sum, n) => sum + (n.taxablePaise || 0), 0);
      const creditedGst = credited.reduce((sum, n) => sum + (n.gstPaise || 0), 0);
      const taxable = (p.commissionPaise - s.commissionPaise) - creditedTaxable;
      const gst = (p.commissionGstPaise - s.commissionGstPaise) - creditedGst;
      if (taxable > 0) {
        notes.push({
          number: await invoiceNumber.next('CRN', at),
          for: 'commission',
          taxablePaise: taxable,
          gstPaise: gst,
          issuedAt: at,
        });
      }
    }

    if (notes.length !== (inv.creditNotes || []).length) {
      await Booking.updateOne({ _id: bookingId }, { $set: { 'invoices.creditNotes': notes } });
    }
  } catch (err) {
    apiLogger.error('credit note numbers not assigned', { bookingId: String(bookingId), err: err.message });
  }
};

/** The guest paid, but someone else confirmed these dates first: refund in full. */
const refundForTakenDates = async ({ booking, razorpayOrderId, razorpayPaymentId, razorpaySignature }) => {
  const claimed = await Booking.findOneAndUpdate(
    { _id: booking._id, status: { $in: CONFIRMABLE } },
    {
      $set: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancellationReason: 'dates_unavailable',
        razorpayPaymentId,
        refundAmountPaise: booking.amountPaise,
        refundStatus: 'pending',
        ...(booking.pricing?.subtotalPaise !== undefined
          ? { 'pricing.settlement': settlementFor(booking, booking.amountPaise) }
          : {}),
      },
      $unset: { expiresAt: 1 },
    },
    { new: true },
  );
  if (!claimed) {
    const current = await Booking.findById(booking._id);
    return { outcome: current?.status === 'confirmed' ? 'already_confirmed' : 'not_confirmable', booking: current };
  }

  await recordCapturedPayment({ booking: claimed, razorpayOrderId, razorpayPaymentId, razorpaySignature });

  try {
    const refund = await razorpayService.refundPayment({
      paymentId: razorpayPaymentId,
      amountPaise: claimed.amountPaise,
      notes: { bookingId: String(claimed._id), reason: 'dates_unavailable' },
      speed: 'normal',
    });
    claimed.refundStatus = 'initiated';
    claimed.razorpayRefundId = refund.id;
    await claimed.save();
    await recordRefundOnPayment({
      razorpayPaymentId,
      refundId: refund.id,
      amountPaise: claimed.amountPaise,
      reason: 'dates_unavailable',
      status: refund.status,
      createdAt: paymentRefunds.razorpayTime(refund),
    });
    return { outcome: 'dates_taken_refunded', booking: claimed };
  } catch (err) {
    // Money is captured and not yet returned: an admin must refund this one.
    apiLogger.error('refund for taken dates failed — needs manual refund', {
      bookingId: String(claimed._id),
      razorpayPaymentId,
      err: err.message,
    });
    // Kept on the payment as a failed refund, so it shows as owed until sent.
    await paymentRefunds.addUnsentRefund({
      razorpayPaymentId,
      amountPaise: claimed.amountPaise,
      reason: 'dates_unavailable',
    });
    claimed.refundStatus = 'failed';
    claimed.refundOwedPaise = claimed.amountPaise;
    await claimed.save();
    return { outcome: 'dates_taken_refund_failed', booking: claimed };
  }
};

/* -------------------------------------------------------------------------- */
/* Cancel                                                                     */
/* -------------------------------------------------------------------------- */

const PAID_STATUSES = ['confirmed', 'accepted'];
const UNPAID_STATUSES = ['pending_payment', 'pending'];

/**
 * The host's share once the guest has been refunded `totalRefundedPaise` in
 * all. Refunds the platform chose to pay for (`platformBorneRefundPaise`)
 * don't reduce it. The rest is split between room price and stay GST in the
 * same proportion the guest paid them. Null for bookings made before pricing
 * was stored.
 */
const settlementFor = (booking, totalRefundedPaise, at = new Date()) => {
  const p = booking.pricing;
  if (!p || typeof p.subtotalPaise !== 'number') return null;
  const paid = p.guestTotalPaise || 0;
  const hostBorne = totalRefundedPaise - (booking.platformBorneRefundPaise || 0);
  const refunded = Math.min(Math.max(0, hostBorne), paid);
  const subtotalRefund = paid > 0 ? Math.round((refunded * p.subtotalPaise) / paid) : 0;
  const gstRefund = refunded - subtotalRefund;
  return { ...pricingService.settleAfterRefund(p, subtotalRefund, gstRefund), settledAt: at };
};

const SETTLE_LOCK_MS = 30 * 1000;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Run `fn` while holding the booking's settle lock. Settling a refund reads
 * the earning lines and credit notes and then adds to them, so two runs at
 * once (the API and the webhook reporting one refund) could add twice; with
 * the lock the second runs after the first and finds nothing left to add.
 * A lock left by a stopped server expires after SETTLE_LOCK_MS.
 */
const withSettleLock = async (bookingId, fn) => {
  const take = (filter) => Booking.findOneAndUpdate(
    { _id: bookingId, ...filter },
    { $set: { settleLockUntil: new Date(Date.now() + SETTLE_LOCK_MS) } },
    { new: true },
  );
  // Wait longer than a lock can last, so a lock left by a stopped server is
  // always taken over rather than failing the caller.
  const giveUpAt = Date.now() + SETTLE_LOCK_MS + 5000;
  let held = false;
  while (!held && Date.now() < giveUpAt) {
    held = Boolean(await take({ settleLockUntil: null }) || await take({ settleLockUntil: { $lt: new Date() } }));
    if (!held) await sleep(50);
  }
  if (!held) throw new Error(`booking ${bookingId} is being settled by another request; try again`);
  try {
    return await fn();
  } finally {
    await Booking.updateOne({ _id: bookingId }, { $unset: { settleLockUntil: 1 } });
  }
};

/**
 * A refund was made outside a cancellation (an admin refund on the payment
 * page, or one issued in the Razorpay dashboard). Bring the booking and the
 * host's earning in line with everything refunded so far: the host's share is
 * recomputed on what the guest still paid, as for a cancellation — except for
 * refunds the platform pays for (`platformBornePaise`, this refund's amount
 * when the admin chose so), which leave the host's share as it was.
 *
 * The total used is what the guest is owed back: refunds sent plus any that
 * failed and wait to be sent again (Payment.refundOwedPaise). So a failed
 * refund changes neither the host's share nor the credit notes; it only
 * flags the booking (refundOwedPaise, refundStatus 'failed').
 *
 * Call it after the refund is on the Payment record. Safe to call again.
 */
const resettleAfterRefund = async (bookingId, opts = {}) => {
  if (!(await Booking.findById(bookingId).select('_id').lean())) return null;
  return withSettleLock(bookingId, () => resettleLocked(bookingId, opts));
};

const resettleLocked = async (bookingId, { platformBornePaise = 0 } = {}) => {
  if (platformBornePaise > 0) {
    await Booking.updateOne({ _id: bookingId }, { $inc: { platformBorneRefundPaise: platformBornePaise } });
  }
  const booking = await Booking.findById(bookingId);
  if (!booking) return null;
  const payment = booking.razorpayPaymentId
    ? await Payment.findOne({ razorpayPaymentId: booking.razorpayPaymentId }).lean()
    : null;
  const totalRefunded = payment ? paymentRefunds.intendedRefundPaise(payment) : booking.refundAmountPaise || 0;

  const set = { refundAmountPaise: totalRefunded };
  if (payment) {
    set.refundOwedPaise = payment.refundOwedPaise || 0;
    const status = paymentRefunds.bookingRefundStatus(payment);
    if (status) set.refundStatus = status;
    const latest = paymentRefunds.latestRefundId(payment);
    if (latest) set.razorpayRefundId = latest;
  }
  const settlement = settlementFor(booking, totalRefunded);
  if (settlement) set['pricing.settlement'] = settlement;
  await Booking.updateOne({ _id: booking._id }, { $set: set });
  await assignCreditNotes(booking._id);

  // Unpaid or never-confirmed bookings have no earning line to change.
  if (settlement && ['confirmed', 'accepted', 'completed', 'cancelled', 'cancelled_by_admin'].includes(booking.status)) {
    try {
      await earnings.applyCancellation(booking, settlement.hostPayoutPaise);
    } catch (err) {
      apiLogger.error('host earning not updated after refund — check this booking', {
        bookingId: String(booking._id), err: err.message,
      });
    }
  }
  return settlement;
};

/** What a cancellation would refund right now, without changing anything. */
const previewRefund = (booking, { refundMode = 'policy', at = new Date() } = {}) => {
  const policy = refundPolicyService.computeRefund({
    terms: refundPolicyService.termsOfBooking(booking),
    checkInDate: booking.checkInDate,
    cancelledAt: at,
    subtotalPaise: booking.subtotalPaise || 0,
    taxPaise: booking.taxPaise || 0,
    serviceFeePaise: booking.serviceFeePaise || 0,
  });

  const alreadyRefunded = booking.refundAmountPaise || 0;
  const refundable = booking.razorpayPaymentId
    ? Math.max(0, (booking.amountPaise || 0) - alreadyRefunded)
    : 0;

  let refundPaise = 0;
  if (refundMode === 'full') refundPaise = refundable;
  else if (refundMode === 'policy') refundPaise = Math.min(policy.totalRefundPaise, refundable);

  return { refundPaise, alreadyRefunded, policy };
};

/**
 * Cancel a booking and refund the guest.
 *
 * @param {Object} p
 * @param {string} p.bookingId
 * @param {'guest'|'admin'} p.by
 * @param {string} [p.guestId]      required when by === 'guest' (ownership)
 * @param {string} [p.adminId]      required when by === 'admin'
 * @param {string} [p.reason]
 * @param {'policy'|'full'|'none'} [p.refundMode]  guests always get 'policy';
 *        admins default to 'full' (the platform cancelled, not the guest)
 */
const cancelBooking = async ({ bookingId, by, guestId, adminId, reason, refundMode }) => {
  const booking = await Booking.findById(bookingId);
  if (!booking) throw new NotFoundError('Booking not found');

  const isAdmin = by === 'admin';
  if (!isAdmin && String(booking.guestId) !== String(guestId)) {
    throw new ValidationError('FORBIDDEN', 'You cannot cancel this booking');
  }

  const paid = PAID_STATUSES.includes(booking.status);
  const unpaid = UNPAID_STATUSES.includes(booking.status);
  if (!paid && !(isAdmin && unpaid)) {
    throw new ValidationError('NOT_CANCELABLE', `Booking is in state ${booking.status}`);
  }

  const mode = isAdmin ? (refundMode || 'full') : 'policy';
  if (!['policy', 'full', 'none'].includes(mode)) {
    throw new ValidationError('VALIDATION', 'refundMode must be policy, full or none');
  }

  const now = new Date();
  const { refundPaise, alreadyRefunded, policy } = paid
    ? previewRefund(booking, { refundMode: mode, at: now })
    : { refundPaise: 0, alreadyRefunded: booking.refundAmountPaise || 0, policy: null };

  // A refund that failed earlier is still owed: send it with this one. (A
  // refund after a failure is counted against what is owed first.)
  const owedPaise = paid && booking.razorpayPaymentId
    ? (await Payment.findOne({ razorpayPaymentId: booking.razorpayPaymentId }).lean())?.refundOwedPaise || 0
    : 0;
  const sendPaise = refundPaise + owedPaise;

  const cancelledStatus = isAdmin ? 'cancelled_by_admin' : 'cancelled';
  const previousStatus = booking.status;
  const settlement = paid ? settlementFor(booking, alreadyRefunded + refundPaise, now) : null;

  // Claim: only one request can move the booking out of its current state.
  const claimed = await Booking.findOneAndUpdate(
    { _id: booking._id, status: previousStatus },
    {
      $set: {
        status: cancelledStatus,
        cancelledAt: now,
        cancellationReason: reason || '',
        refundAmountPaise: alreadyRefunded + refundPaise,
        refundStatus: sendPaise > 0 ? 'pending' : (booking.refundStatus || 'none'),
        ...(isAdmin ? { cancelledByAdminId: adminId } : {}),
        ...(settlement ? { 'pricing.settlement': settlement } : {}),
      },
    },
    { new: true },
  );
  if (!claimed) {
    throw new ValidationError('NOT_CANCELABLE', 'Booking was changed by another request');
  }

  let sent = null;
  if (sendPaise > 0) {
    let refund;
    try {
      refund = await razorpayService.refundPayment({
        paymentId: claimed.razorpayPaymentId,
        amountPaise: sendPaise,
        notes: {
          bookingId: String(claimed._id),
          reason: reason || '',
          ...(isAdmin ? { actorAdminId: String(adminId) } : {}),
        },
        speed: 'normal',
      });
    } catch (err) {
      apiLogger.error('razorpay.refundPayment failed', { bookingId: String(claimed._id), err: err.message });
      // Nothing was refunded: put the booking back exactly as it was.
      await Booking.updateOne(
        { _id: claimed._id, status: cancelledStatus, refundStatus: 'pending' },
        {
          $set: {
            status: previousStatus,
            refundAmountPaise: alreadyRefunded,
            ...(booking.refundStatus ? { refundStatus: booking.refundStatus } : {}),
          },
          $unset: {
            cancelledAt: 1,
            cancellationReason: 1,
            cancelledByAdminId: 1,
            'pricing.settlement': 1,
            ...(booking.refundStatus ? {} : { refundStatus: 1 }),
          },
        },
      );
      throw new ValidationError('REFUND_FAILED', 'Refund could not be initiated');
    }
    sent = refund;
  }

  if (sent) {
    const recorded = await paymentRefunds.applyRefund({
      razorpayPaymentId: claimed.razorpayPaymentId,
      refundId: sent.id,
      amountPaise: sendPaise,
      reason,
      status: sent.status,
      adminId: isAdmin ? adminId : undefined,
      createdAt: paymentRefunds.razorpayTime(sent),
    });
    claimed.refundStatus = 'initiated';
    claimed.razorpayRefundId = sent.id;
    claimed.refundOwedPaise = recorded?.payment?.refundOwedPaise || 0;
    await claimed.save();
  }
  await availability.releaseNights(claimed._id);

  // Held so the refund's webhook, arriving now, can't settle this booking at
  // the same time.
  await withSettleLock(claimed._id, async () => {
    if (sent) await assignCreditNotes(claimed._id, now);
    if (settlement) {
      try {
        await earnings.applyCancellation(claimed, settlement.hostPayoutPaise);
      } catch (err) {
        apiLogger.error('host earning not updated after cancellation — check this booking', {
          bookingId: String(claimed._id), err: err.message,
        });
      }
    }
  });

  return { booking: claimed, refundPaise, policy };
};

export default {
  CONFIRMABLE,
  settlementFor,
  resettleAfterRefund,
  confirmPaidBooking,
  cancelBooking,
  previewRefund,
  recordCapturedPayment,
  recordRefundOnPayment,
};
