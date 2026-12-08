/**
 * Admin payments list: tabs by what a payment was for (bookings, plans),
 * refunds and failures kept apart, old test records that never went through
 * Razorpay kept out of "All", search across people and Razorpay ids, and a
 * 30-day summary for the page header.
 *
 * Rows are an allowlist: no Razorpay signature, no raw meta. They keep the
 * fields older callers read (_id, amount, status, meta.kind, bookingId).
 */
import mongoose from 'mongoose';

import Payment from '../models/payment.model.js';
import User from '../models/user.model.js';
import Booking from '../models/booking.model.js';
import Subscription from '../models/subscription.model.js';
import Listing from '../models/listing.model.js';
import HostEarning from '../models/hostEarning.model.js';
import AuditLog from '../models/auditLog.model.js';
import Admin from '../models/admin.model.js';
import { todayUtc, stageOf } from './bookingAdmin.controller.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';
import { serverError } from '../utils/serverError.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id) && /^[0-9a-f]{24}$/i.test(String(id));
const DAY = 24 * 60 * 60 * 1000;
const IST_MS = 5.5 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Money actually taken (a refund doesn't undo that it was taken). */
const TAKEN = ['captured', 'refunded', 'partially_refunded'];
const PLAN_LABEL = { host_plan: 'Host plan', premium_monthly: 'Guest Premium (retired)' };

/** One rule per tab, shared by the list and the counts. */
const viewRules = () => ({
  all: { razorpayPaymentId: { $ne: null } },
  bookings: { bookingId: { $ne: null } },
  plans: { 'meta.kind': 'subscription' },
  refunded: { $or: [{ refundedAmount: { $gt: 0 } }, { refundOwedPaise: { $gt: 0 } }] },
  // A refund failed and hasn't been sent again: the payer is still owed it.
  owed: { refundOwedPaise: { $gt: 0 } },
  failed: { razorpayPaymentId: { $ne: null }, status: { $in: ['failed', 'created'] } },
  // Never went through Razorpay: early test data, with no status or date.
  test: { razorpayPaymentId: null, bookingId: null },
});
const VIEWS = ['all', 'bookings', 'plans', 'refunded', 'owed', 'failed', 'test'];

const kindOf = (p) => (p.bookingId ? 'booking' : p.meta?.kind === 'subscription' ? 'plan' : p.razorpayPaymentId ? 'other' : 'test');

const istDayRange = (from, to) => ({
  start: DATE_RE.test(from || '') ? new Date(new Date(`${from}T00:00:00Z`).getTime() - IST_MS) : null,
  end: DATE_RE.test(to || '') ? new Date(new Date(`${to}T00:00:00Z`).getTime() - IST_MS + DAY) : null,
});

const buildFilter = async (query, q) => {
  const rules = viewRules();
  const view = VIEWS.includes(query.view) ? query.view : 'all';
  const parts = [];
  const personOrBooking = isOid(query.userId) || isOid(query.bookingId);
  // An exact status (older links) replaces the tab; so does looking up one
  // person or booking without a tab, so nothing of theirs is hidden.
  if (query.status) parts.push({ status: String(query.status) });
  else if (!(personOrBooking && !query.view) && !(view === 'all' && q)) parts.push(rules[view]);

  if (isOid(query.userId)) parts.push({ userId: new mongoose.Types.ObjectId(String(query.userId)) });
  if (isOid(query.bookingId)) parts.push({ bookingId: new mongoose.Types.ObjectId(String(query.bookingId)) });

  const { start, end } = istDayRange(query.from, query.to);
  if (start || end) parts.push({ createdAt: { ...(start ? { $gte: start } : {}), ...(end ? { $lt: end } : {}) } });

  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    const people = await User.find({ $or: [{ name: rx }, { phone: rx }, { email: rx }, { deletedPhone: rx }, { deletedEmail: rx }] }).select('_id').limit(500).lean();
    const or = [{ userId: { $in: people.map((p) => p._id) } }, { razorpayPaymentId: rx }, { razorpayOrderId: rx }];
    if (isOid(q)) or.push({ _id: new mongoose.Types.ObjectId(q) }, { bookingId: new mongoose.Types.ObjectId(q) });
    parts.push({ $or: or });
  }
  if (parts.length === 0) return {};
  return parts.length === 1 ? parts[0] : { $and: parts };
};

/**
 * GET /admin/payments
 *   view     all (Razorpay payments) | bookings | plans | refunded | owed (a refund failed) | failed | test
 *   q        payer name/phone/email, Razorpay payment or order id, payment or booking id
 *   userId, bookingId, from, to (YYYY-MM-DD, India time)
 *   status   older filter: one exact status, replacing the tab
 */
const listPayments = async (req, res) => {
  try {
    const { page, limit, skip, q } = parsePagination(req.query);
    const filter = await buildFilter(req.query, q);
    const sort = req.query.sort === 'amount' ? { amount: -1, _id: -1 } : req.query.sort === 'oldest' ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };

    const [items, total] = await Promise.all([
      Payment.find(filter)
        .select('userId bookingId amount currency status razorpayOrderId razorpayPaymentId refundedAmount refundOwedPaise refunds failureReason capturedAt meta.kind meta.plan meta.subscriptionId createdAt')
        .populate('userId', 'name phone email deletedPhone deletedEmail status profileImage')
        .sort(sort).skip(skip).limit(limit).lean(),
      Payment.countDocuments(filter),
    ]);

    const bookingIds = items.filter((p) => p.bookingId).map((p) => p.bookingId);
    const subIds = items.map((p) => p.meta?.subscriptionId).filter(isOid);
    // A failed payment (written by the webhook) carries only its order id: find what it was for.
    const orphanOrders = items.filter((p) => !p.bookingId && !p.meta?.kind && p.razorpayOrderId).map((p) => p.razorpayOrderId);
    const [bookings, subs] = await Promise.all([
      Booking.find({ $or: [{ _id: { $in: bookingIds } }, { razorpayOrderId: { $in: orphanOrders } }] })
        .select('listingId checkInDate checkOutDate status razorpayOrderId').populate('listingId', 'title city imageUrls').lean(),
      Subscription.find({ $or: [{ _id: { $in: subIds } }, { razorpayOrderId: { $in: orphanOrders } }] })
        .select('plan planName durationCount durationUnit razorpayOrderId').lean(),
    ]);
    const bookingBy = new Map(bookings.map((b) => [String(b._id), b]));
    const bookingByOrder = new Map(bookings.filter((b) => b.razorpayOrderId).map((b) => [b.razorpayOrderId, b]));
    const subBy = new Map(subs.map((s) => [String(s._id), s]));
    const subByOrder = new Map(subs.filter((s) => s.razorpayOrderId).map((s) => [s.razorpayOrderId, s]));
    const now = Date.now();

    const data = items.map((p) => {
      const u = p.userId && typeof p.userId === 'object' ? p.userId : null;
      const b = p.bookingId ? bookingBy.get(String(p.bookingId)) : !p.meta?.kind && p.razorpayOrderId ? bookingByOrder.get(p.razorpayOrderId) : null;
      const s = p.meta?.subscriptionId ? subBy.get(String(p.meta.subscriptionId)) : !b && !p.meta?.kind && p.razorpayOrderId ? subByOrder.get(p.razorpayOrderId) : null;
      const refunds = p.refunds || [];
      const planKey = s?.plan || p.meta?.plan;
      const isPlan = p.meta?.kind === 'subscription' || !!s;
      return {
        _id: p._id,
        kind: b ? 'booking' : isPlan ? 'plan' : kindOf(p),
        status: p.status || null,
        amount: p.amount || 0,
        currency: p.currency || 'INR',
        refundedAmount: p.refundedAmount || 0,
        refundOwedPaise: p.refundOwedPaise || 0,
        razorpayPaymentId: p.razorpayPaymentId || null,
        razorpayOrderId: p.razorpayOrderId || null,
        bookingId: p.bookingId ? String(p.bookingId) : b ? String(b._id) : null,
        userId: u ? String(u._id) : p.userId ? String(p.userId) : null,
        meta: p.meta?.kind ? { kind: p.meta.kind, plan: p.meta.plan || null, subscriptionId: p.meta.subscriptionId || null } : null,
        failureReason: p.failureReason || null,
        capturedAt: p.capturedAt || null,
        // Old test records have no createdAt: the id still says when it was made.
        createdAt: p.createdAt || p._id.getTimestamp(),
        dateFromId: !p.createdAt,
        refunds: {
          count: refunds.length,
          // Started but not confirmed by Razorpay yet; stuck after two days.
          // A failed refund counts only until it has been sent again.
          pending: refunds.filter((r) => ['pending', 'initiated'].includes(r.status)).length,
          stuck: refunds.filter((r) => (r.status === 'failed' && (p.refundOwedPaise || 0) > 0)
            || (['pending', 'initiated'].includes(r.status) && new Date(r.createdAt).getTime() < now - 2 * DAY)).length,
        },
        user: u ? {
          _id: u._id,
          name: u.name || null,
          phone: u.deletedPhone || u.phone || null,
          email: u.deletedEmail || (u.status === 'deleted' ? null : u.email) || null,
          deleted: u.status === 'deleted',
          profileImage: u.profileImage || null,
        } : null,
        booking: b ? {
          _id: b._id,
          status: b.status,
          checkInDate: b.checkInDate,
          checkOutDate: b.checkOutDate,
          listing: b.listingId && typeof b.listingId === 'object'
            ? { _id: b.listingId._id, title: b.listingId.title || null, city: b.listingId.city || null, image: b.listingId.imageUrls?.[0] || null }
            : null,
        } : null,
        plan: isPlan ? {
          label: PLAN_LABEL[planKey] || 'Plan',
          name: s?.planName || null,
          duration: s?.durationCount ? `${s.durationCount} ${s.durationUnit}${s.durationCount === 1 ? '' : 's'}` : null,
        } : null,
      };
    });

    return res.status(200).json({ data, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return serverError(req, res, err);
  }
};

/**
 * GET /admin/payments/summary — tab counts and the last 30 days: money taken
 * (by when it was captured), refunded (by when each refund was made), net,
 * split by bookings and plans; refunds that need a look; taken per day.
 */
const paymentsSummary = async (req, res) => {
  try {
    const now = Date.now();
    const since30 = new Date(now - 30 * DAY);
    const since60 = new Date(now - 60 * DAY);
    const rules = viewRules();
    const takenAt = { $ifNull: ['$capturedAt', '$createdAt'] };
    const count = (match) => [{ $match: match }, { $count: 'n' }];

    const [r] = await Payment.aggregate([
      { $facet: {
        ...Object.fromEntries(VIEWS.map((v) => [`view_${v}`, count(rules[v])])),
        taken30: [
          { $match: { status: { $in: TAKEN } } },
          { $addFields: { at: takenAt } },
          { $match: { at: { $gte: since30 } } },
          { $group: {
            _id: null,
            n: { $sum: 1 },
            sum: { $sum: '$amount' },
            bookings: { $sum: { $cond: [{ $gt: ['$bookingId', null] }, '$amount', 0] } },
            plans: { $sum: { $cond: [{ $eq: ['$meta.kind', 'subscription'] }, '$amount', 0] } },
          } },
        ],
        takenPrev30: [
          { $match: { status: { $in: TAKEN } } },
          { $addFields: { at: takenAt } },
          { $match: { at: { $gte: since60, $lt: since30 } } },
          { $group: { _id: null, sum: { $sum: '$amount' } } },
        ],
        refunded30: [
          { $unwind: '$refunds' },
          { $match: { 'refunds.createdAt': { $gte: since30 }, 'refunds.status': { $ne: 'failed' } } },
          { $group: { _id: null, n: { $sum: 1 }, sum: { $sum: '$refunds.amount' } } },
        ],
        refundsStuck: [
          { $unwind: '$refunds' },
          { $match: { $or: [
            { 'refunds.status': 'failed', refundOwedPaise: { $gt: 0 } },
            { 'refunds.status': { $in: ['pending', 'initiated'] }, 'refunds.createdAt': { $lt: new Date(now - 2 * DAY) } },
          ] } },
          { $count: 'n' },
        ],
        failed30: count({ status: 'failed', createdAt: { $gte: since30 } }),
        daily: [
          { $match: { status: { $in: TAKEN } } },
          { $addFields: { at: takenAt } },
          { $match: { at: { $gte: since30 } } },
          { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$at', timezone: '+05:30' } }, n: { $sum: 1 }, sum: { $sum: '$amount' } } },
        ],
      } },
    ]);

    const n = (key) => r[key]?.[0]?.n || 0;
    const t30 = r.taken30[0] || { n: 0, sum: 0, bookings: 0, plans: 0 };
    const ref30 = r.refunded30[0] || { n: 0, sum: 0 };
    const byDay = new Map(r.daily.map((d) => [d._id, d]));
    const daily = Array.from({ length: 30 }, (_, i) => {
      const date = new Date(now + IST_MS - (29 - i) * DAY).toISOString().slice(0, 10);
      const d = byDay.get(date);
      return { date, count: d?.n || 0, amountPaise: d?.sum || 0 };
    });

    return res.status(200).json({
      data: {
        views: Object.fromEntries(VIEWS.map((v) => [v, n(`view_${v}`)])),
        last30Days: {
          payments: t30.n,
          takenPaise: t30.sum,
          bookingsPaise: t30.bookings,
          plansPaise: t30.plans,
          refundedPaise: ref30.sum,
          refunds: ref30.n,
          netPaise: t30.sum - ref30.sum,
          failed: n('failed30'),
        },
        previous30Days: { takenPaise: r.takenPrev30[0]?.sum || 0 },
        refundsNeedingAttention: n('refundsStuck'),
        daily,
      },
    });
  } catch (err) {
    return serverError(req, res, err);
  }
};

/* -------------------------------------------------------------------------- */
/* Detail                                                                     */
/* -------------------------------------------------------------------------- */

const personOf = (u) => (u && typeof u === 'object' ? {
  _id: u._id,
  name: u.name || null,
  // A deleted account's contact details are replaced with placeholders; show the originals.
  phone: u.deletedPhone || u.phone || null,
  email: u.deletedEmail || (u.status === 'deleted' ? null : u.email) || null,
  deleted: u.status === 'deleted',
  suspended: u.status === 'suspended',
  profileImage: u.profileImage || null,
  memberSince: u.createdAt || null,
} : null);

const PERSON_FIELDS = 'name email phone deletedPhone deletedEmail status profileImage createdAt';
const HISTORY_LABEL = {
  'payment.refund': 'Refunded the payer',
  'payment.refund_outside': 'Paid a failed refund outside Razorpay',
  'booking.cancel': 'Cancelled the booking',
};

/**
 * GET /admin/payments/:id — the payment (no Razorpay signature: only whether
 * one was verified) plus:
 *   kind, user           what it was for and who paid
 *   booking              the stay, its listing and host, the money split, and where the host's payout stands
 *   plan                 the plan bought, its active window, invoice and credit notes
 *   refunds              each with the admin who sent it
 *   refund               how much can still be refunded, or why it can't
 *   attempts             other payment records for the same checkout
 *   history              admin actions on this payment and its booking (super_admin, admin)
 */
const getPaymentAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const p = await Payment.findById(id).populate('userId', PERSON_FIELDS).lean();
    if (!p) return res.status(404).json({ message: 'payment not found' });

    const orderId = p.razorpayOrderId || null;
    // Booking: by id, or (a failed payment from the webhook) by its order id.
    const booking = p.bookingId
      ? await Booking.findById(p.bookingId).lean()
      : !p.meta?.kind && orderId ? await Booking.findOne({ razorpayOrderId: orderId }).lean() : null;
    const sub = !booking && (p.meta?.subscriptionId || (!p.meta?.kind && orderId))
      ? await Subscription.findOne(isOid(p.meta?.subscriptionId) ? { _id: p.meta.subscriptionId } : { razorpayOrderId: orderId }).lean()
      : null;

    const adminIds = (p.refunds || []).map((r) => r.processedByAdminId).filter(Boolean);
    const isAdminRole = ['super_admin', 'admin'].includes(req.admin?.role);
    const [listing, host, earningLines, attempts, admins, history] = await Promise.all([
      booking?.listingId ? Listing.findById(booking.listingId).select('title city state imageUrls status').lean() : null,
      booking?.hostId ? User.findById(booking.hostId).select(PERSON_FIELDS).lean() : null,
      booking ? HostEarning.find({ bookingId: booking._id }).populate('payoutId', 'status reference paidAt').sort({ createdAt: 1 }).lean() : [],
      Payment.find({
        _id: { $ne: p._id },
        $or: [
          ...(booking ? [{ bookingId: booking._id }] : []),
          ...(orderId ? [{ razorpayOrderId: orderId }] : []),
        ],
      }).select('status amount razorpayPaymentId failureReason createdAt').sort({ createdAt: -1 }).limit(10).lean()
        .then((rows) => (booking || orderId ? rows : [])),
      adminIds.length ? Admin.find({ _id: { $in: adminIds } }).select('email name').lean() : [],
      isAdminRole ? AuditLog.find({ $or: [
        { 'target.model': 'Payment', 'target.id': p._id },
        ...(booking ? [{ 'target.model': 'Booking', 'target.id': booking._id, action: 'booking.cancel' }] : []),
      ] }).sort({ createdAt: -1 }).limit(20).lean() : null,
    ]);
    const adminBy = new Map(admins.map((a) => [String(a._id), a]));

    const amount = p.amount || 0;
    const refunded = p.refundedAmount || 0;
    const refundable = Math.max(0, amount - refunded);
    // Failed refunds are not counted in refundedAmount; what of them hasn't
    // been sent again is owed (refundOwedPaise) and can be refunded from here.
    const failedRefundPaise = (p.refunds || []).filter((r) => r.status === 'failed').reduce((sum, r) => sum + (r.amount || 0), 0);
    const owedPaise = p.refundOwedPaise || 0;
    // The refund endpoint's own conditions, in words.
    const refundBlocked = !p.razorpayPaymentId ? 'Not a Razorpay payment: nothing was charged, so nothing can be refunded.'
      : !['captured', 'partially_refunded'].includes(p.status) ? (p.status === 'refunded' ? 'Already refunded in full.' : 'The payment was never completed, so nothing was charged.')
        : refundable <= 0 ? 'Already refunded in full.' : null;

    const T = todayUtc();
    const pr = booking?.pricing || {};
    const settled = pr.settlement && typeof pr.settlement.hostPayoutPaise === 'number' ? pr.settlement : null;
    const line = earningLines.find((e) => e.kind === 'booking');
    const kind = booking ? 'booking' : sub || p.meta?.kind === 'subscription' ? 'plan' : p.razorpayPaymentId ? 'other' : 'test';
    const planKey = sub?.plan || p.meta?.plan;

    return res.status(200).json({
      data: {
        payment: {
          _id: p._id,
          status: p.status || null,
          amount,
          currency: p.currency || 'INR',
          refundedAmount: refunded,
          provider: p.provider || 'razorpay',
          razorpayPaymentId: p.razorpayPaymentId || null,
          razorpayOrderId: orderId,
          bookingId: booking ? String(booking._id) : p.bookingId ? String(p.bookingId) : null,
          userId: p.userId && typeof p.userId === 'object' ? String(p.userId._id) : p.userId ? String(p.userId) : null,
          meta: p.meta?.kind ? { kind: p.meta.kind, plan: p.meta.plan || null, subscriptionId: p.meta.subscriptionId || null } : null,
          failureReason: p.failureReason || null,
          capturedAt: p.capturedAt || null,
          createdAt: p.createdAt || p._id.getTimestamp(),
          updatedAt: p.updatedAt || null,
          refunds: (p.refunds || []).map((r) => {
            const a = r.processedByAdminId ? adminBy.get(String(r.processedByAdminId)) : null;
            return {
              refundId: r.refundId || null,
              amount: r.amount || 0,
              reason: r.reason || null,
              status: r.status || null,
              createdAt: r.createdAt || null,
              failedAt: r.failedAt || null,
              bearer: r.bearer || null,
              reference: r.reference || null, // paid_outside: bank transfer reference
              by: r.processedByAdminId ? { kind: 'admin', email: a?.email || null } : { kind: 'system', email: null },
            };
          }),
        },
        kind,
        dateFromId: !p.createdAt,
        // Verified when the checkout came back; the value itself stays on the server.
        signatureVerified: !!p.razorpaySignature,
        user: personOf(p.userId),
        refund: { refundablePaise: refundBlocked ? 0 : refundable, blockedReason: refundBlocked, needsBearer: !!booking, failedRefundPaise, owedPaise, hasBreakdown: !!booking?.pricing?.hostPayoutPaise || booking?.pricing?.hostPayoutPaise === 0 },
        booking: booking ? {
          _id: booking._id,
          status: booking.status,
          stage: stageOf(booking, T),
          checkInDate: booking.checkInDate,
          checkOutDate: booking.checkOutDate,
          nights: pr.nights || Math.max(1, Math.round((new Date(booking.checkOutDate) - new Date(booking.checkInDate)) / DAY)),
          guests: booking.guests || {},
          cancellationPolicy: booking.cancellationPolicy || null,
          listing: listing ? { _id: listing._id, title: listing.title || null, city: listing.city || null, state: listing.state || null, image: listing.imageUrls?.[0] || null, status: listing.status || null } : null,
          host: personOf(host),
          money: pr.guestTotalPaise !== undefined ? {
            guestPaidPaise: pr.guestTotalPaise,
            stayGstPaise: pr.stayGstPaise || 0,
            commissionPct: pr.commissionPct ?? null,
            commissionPaise: (settled || pr).commissionPaise ?? null,
            hostEarnsPaise: (settled || pr).hostPayoutPaise ?? null,
            afterRefund: !!settled,
            // Refunds the platform chose to pay for: the host's share is untouched by them.
            platformBornePaise: booking.platformBorneRefundPaise || 0,
          } : null,
          payout: line ? {
            status: line.status,
            amountPaise: line.amountPaise,
            payableFrom: line.payableFrom,
            payout: line.payoutId && typeof line.payoutId === 'object'
              ? { _id: line.payoutId._id, status: line.payoutId.status, reference: line.payoutId.reference || null, paidAt: line.payoutId.paidAt || null }
              : null,
            adjustmentsPaise: earningLines.filter((e) => e.kind === 'adjustment').reduce((sum, e) => sum + e.amountPaise, 0),
          } : null,
        } : null,
        plan: kind === 'plan' ? {
          label: PLAN_LABEL[planKey] || 'Plan',
          name: sub?.planName || null,
          duration: sub?.durationCount ? `${sub.durationCount} ${sub.durationUnit}${sub.durationCount === 1 ? '' : 's'}` : null,
          status: sub?.status || null,
          activeFrom: sub?.activeFrom || null,
          activeUntil: sub?.activeUntil || null,
          basePaise: sub?.basePaise ?? null,
          gstPaise: sub?.gstPaise ?? null,
          invoiceNumber: sub?.invoiceNumber || null,
          creditNotes: (sub?.creditNotes || []).map((n) => ({ number: n.number, refundPaise: n.refundPaise, issuedAt: n.issuedAt })),
          subscriptionId: sub?._id || null,
        } : null,
        attempts: attempts.map((a) => ({ _id: a._id, status: a.status || null, amount: a.amount || 0, razorpayPaymentId: a.razorpayPaymentId || null, failureReason: a.failureReason || null, createdAt: a.createdAt || a._id.getTimestamp() })),
        history: history ? history.map((h) => ({
          _id: h._id,
          action: h.action,
          label: HISTORY_LABEL[h.action] || h.action,
          by: h.actorEmail || null,
          at: h.createdAt,
          reason: h.payload?.reason || null,
          detail: h.action === 'payment.refund' && typeof h.payload?.amount === 'number'
            ? `₹${(h.payload.amount / 100).toLocaleString('en-IN')}${h.payload.bearer ? `, paid for by the ${h.payload.bearer}` : ''}`
            : h.action === 'payment.refund_outside' && typeof h.payload?.amount === 'number'
              ? `₹${(h.payload.amount / 100).toLocaleString('en-IN')}, reference ${h.payload.reference || '—'}`
            : h.action === 'booking.cancel' && typeof h.payload?.refundPaise === 'number'
              ? `₹${(h.payload.refundPaise / 100).toLocaleString('en-IN')} refunded`
              : null,
        })) : null,
      },
    });
  } catch (err) {
    return serverError(req, res, err);
  }
};

export { listPayments, paymentsSummary, getPaymentAdmin, viewRules as paymentViewRules };

