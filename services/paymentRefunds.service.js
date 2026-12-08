/**
 * The refunds on a Payment record, kept in one place.
 *
 *   refundedAmount   money actually on its way back: every refund except
 *                    failed ones
 *   refundOwedPaise  money still owed to the payer because a refund failed
 *                    (or Razorpay refused to start it), less any refund sent
 *                    after that failure. A later refund, from the admin panel
 *                    or the Razorpay dashboard, replaces the failed one.
 *   status           captured / partially_refunded / refunded, from refundedAmount
 *
 * Every change goes through `applyRefund` or `addUnsentRefund`, which read the
 * record, work out the new state and write it back only if nobody else wrote
 * in between (`refundsRev`), retrying otherwise. So the same refund arriving
 * from the API and from a webhook at once is still counted once.
 *
 * A failed refund changes the money moved, not what the payer is owed: the
 * booking keeps its refund total (and the host's share) and is flagged until
 * the refund is sent again.
 */
import Payment from '../models/payment.model.js';

const TAKEN = ['captured', 'partially_refunded', 'refunded'];
/** Status of a refund the team paid outside Razorpay (no refund id). */
const OUTSIDE = 'paid_outside';
const MAX_TRIES = 8;

const sum = (list) => list.reduce((s, r) => s + (Number(r.amount) || 0), 0);
const time = (d) => (d ? new Date(d).getTime() : 0);

/** status and refundOwedPaise for a payment in the state `p`. */
const derive = (p) => {
  const refunds = p.refunds || [];
  const failed = refunds.filter((r) => r.status === 'failed');
  let owed = 0;
  if (failed.length) {
    // Refunds started after the first failed one was started count towards
    // it (a re-send is always started after the refund it replaces).
    const since = Math.min(...failed.map((r) => time(r.createdAt)));
    const resent = refunds.filter((r) => r.status !== 'failed' && time(r.createdAt) >= since);
    owed = Math.max(0, sum(failed) - sum(resent));
  }
  const refunded = p.refundedAmount || 0;
  let { status } = p;
  if (TAKEN.includes(status)) {
    status = refunded <= 0 ? 'captured' : refunded >= (p.amount || 0) ? 'refunded' : 'partially_refunded';
  }
  return { status, refundOwedPaise: owed };
};

/**
 * Change a payment's refunds with `change(draft)`, which edits
 * `draft.refunds` and `draft.refundedAmount` and returns what it wants
 * returned. Written only when nobody changed the record meanwhile.
 * Returns { payment (lean, after), result } or null when there's no payment.
 */
const update = async (razorpayPaymentId, change) => {
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const p = await Payment.findOne({ razorpayPaymentId }).lean();
    if (!p) return null;
    const draft = {
      refunds: (p.refunds || []).map((r) => ({ ...r })),
      refundedAmount: p.refundedAmount || 0,
    };
    const result = change(draft, p);
    const next = derive({ ...p, ...draft });
    const same = JSON.stringify(draft.refunds) === JSON.stringify(p.refunds || [])
      && draft.refundedAmount === (p.refundedAmount || 0)
      && next.status === p.status
      && next.refundOwedPaise === (p.refundOwedPaise || 0);
    if (same) return { payment: p, result };

    const rev = p.refundsRev || 0;
    const written = await Payment.updateOne(
      { _id: p._id, refundsRev: rev === 0 ? { $in: [0, null] } : rev },
      {
        $set: {
          refunds: draft.refunds,
          refundedAmount: draft.refundedAmount,
          status: next.status,
          refundOwedPaise: next.refundOwedPaise,
        },
        $inc: { refundsRev: 1 },
      },
    );
    if (written.matchedCount) return { payment: await Payment.findById(p._id).lean(), result };
  }
  throw new Error(`refunds of payment ${razorpayPaymentId} kept changing; try again`);
};

/**
 * Record a refund, or a new status for one already recorded. Moving into or
 * out of 'failed' takes its amount off, or puts it back on, refundedAmount.
 *
 * `createdAt` is when Razorpay created the refund (its created_at), when
 * known; otherwise `at`, the time it is recorded.
 *
 * @returns {Promise<null|{ payment: object, isNew: boolean, failedNow: boolean }>}
 *   isNew      the refund wasn't recorded before
 *   failedNow  it was counted as refunded and has now failed
 */
const applyRefund = async ({ razorpayPaymentId, refundId, amountPaise, status, reason, adminId, bearer, createdAt, at = new Date() }) => {
  const st = status || 'initiated';
  const out = await update(razorpayPaymentId, (draft) => {
    const entry = draft.refunds.find((r) => r.refundId === refundId);
    if (!entry) {
      const amount = Number(amountPaise);
      draft.refunds.push({
        refundId,
        amount,
        reason: reason || '',
        status: st,
        createdAt: createdAt || at,
        ...(st === 'failed' ? { failedAt: at } : {}),
        ...(adminId ? { processedByAdminId: adminId } : {}),
        ...(bearer ? { bearer } : {}),
      });
      if (st !== 'failed') draft.refundedAmount += amount;
      return { isNew: true, failedNow: false };
    }
    const was = entry.status;
    entry.status = st;
    if (was !== 'failed' && st === 'failed') {
      draft.refundedAmount -= Number(entry.amount) || 0;
      entry.failedAt = at;
      return { isNew: false, failedNow: true };
    }
    if (was === 'failed' && st !== 'failed') {
      draft.refundedAmount += Number(entry.amount) || 0;
      delete entry.failedAt;
    }
    return { isNew: false, failedNow: false };
  });
  if (!out) return null;
  return { payment: out.payment, ...out.result };
};

/**
 * Razorpay refused to start a refund we owe (so there is no refund id): keep
 * it on the record as a failed refund, so it is owed and shown like one.
 */
const addUnsentRefund = async ({ razorpayPaymentId, amountPaise, reason, at = new Date() }) => {
  const out = await update(razorpayPaymentId, (draft) => {
    draft.refunds.push({
      refundId: null,
      amount: Number(amountPaise),
      reason: reason || '',
      status: 'failed',
      createdAt: at,
      failedAt: at,
    });
  });
  return out ? out.payment : null;
};

/**
 * The team paid an owed refund back some other way (a bank transfer, say).
 * Recorded as money returned, so it can't also be refunded through
 * Razorpay, and it counts towards what was owed like a re-sent refund.
 * Never more than is owed at the moment it is written.
 *
 * @returns {Promise<null|{ payment: object, paidPaise: number }>} null when
 *   there's no payment; throws OVER_OWED when the amount is more than owed.
 */
const addOutsideRefund = async ({ razorpayPaymentId, amountPaise, reference, reason, adminId, at = new Date() }) => {
  const out = await update(razorpayPaymentId, (draft, p) => {
    const owed = derive({ ...p, ...draft }).refundOwedPaise;
    const amount = amountPaise === undefined || amountPaise === null ? owed : Number(amountPaise);
    if (!(amount > 0) || amount > owed) return { error: owed };
    draft.refunds.push({
      refundId: null,
      amount,
      reason: reason || '',
      status: OUTSIDE,
      reference,
      createdAt: at,
      ...(adminId ? { processedByAdminId: adminId } : {}),
    });
    draft.refundedAmount += amount;
    return { paidPaise: amount };
  });
  if (!out) return null;
  if (out.result.error !== undefined) {
    const err = new Error(out.result.error > 0 ? `At most ${out.result.error} paise is owed` : 'Nothing is owed on this payment');
    err.code = 'OVER_OWED';
    err.owedPaise = out.result.error;
    throw err;
  }
  return { payment: out.payment, paidPaise: out.result.paidPaise };
};

/** Razorpay's created_at (unix seconds) as a Date, or undefined. */
const razorpayTime = (entity) => (Number(entity?.created_at) > 0 ? new Date(Number(entity.created_at) * 1000) : undefined);

/** What the payer is meant to get back in all: sent plus still owed. */
const intendedRefundPaise = (payment) => (payment?.refundedAmount || 0) + (payment?.refundOwedPaise || 0);

/** The booking's refundStatus, mirroring the payment's refunds. */
const bookingRefundStatus = (payment) => {
  if ((payment?.refundOwedPaise || 0) > 0) return 'failed';
  const sent = (payment?.refunds || []).filter((r) => r.status !== 'failed' && (r.refundId || r.status === OUTSIDE));
  if (!sent.length) return null;
  const latest = sent.reduce((a, b) => (time(b.createdAt) >= time(a.createdAt) ? b : a));
  // Paid outside Razorpay: the money has reached the guest.
  return latest.status === OUTSIDE ? 'processed' : latest.status || 'initiated';
};

/** The latest refund with an id (for Booking.razorpayRefundId). */
const latestRefundId = (payment) => {
  const withId = (payment?.refunds || []).filter((r) => r.refundId);
  if (!withId.length) return null;
  return withId.reduce((a, b) => (time(b.createdAt) >= time(a.createdAt) ? b : a)).refundId;
};

export default {
  derive,
  applyRefund,
  addUnsentRefund,
  addOutsideRefund,
  OUTSIDE,
  razorpayTime,
  intendedRefundPaise,
  bookingRefundStatus,
  latestRefundId,
};
