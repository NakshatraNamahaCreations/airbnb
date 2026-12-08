/**
 * Admin bookings list: tabs by where a stay is (upcoming, staying now,
 * completed, cancelled), payment attempts that were never paid kept apart,
 * search across guest, host and listing, and a summary for the page header.
 *
 * Stay dates are calendar days stored as UTC midnight, so "today" is India's
 * calendar day at UTC midnight.
 */
import mongoose from 'mongoose';

import Booking from '../models/booking.model.js';
import User from '../models/user.model.js';
import Listing from '../models/listing.model.js';
import HostEarning from '../models/hostEarning.model.js';
import Payment from '../models/payment.model.js';
import Feedback from '../models/feedback.model.js';
import AuditLog from '../models/auditLog.model.js';
import Admin from '../models/admin.model.js';
import bookingLifecycle from '../services/bookingLifecycle.service.js';
import refundPolicy from '../services/refundPolicy.service.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';
import { serverError } from '../utils/serverError.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id) && /^[0-9a-f]{24}$/i.test(String(id));
const DAY = 24 * 60 * 60 * 1000;
const IST_MS = 5.5 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CONFIRMED = ['confirmed', 'accepted'];
const DONE = ['completed', 'no_show'];
const CANCELLED = ['cancelled', 'cancelled_by_admin', 'cancelled_by_guest'];
/** Payment never completed (or a request never accepted): not a booking. */
const UNPAID = ['pending_payment', 'expired', 'failed', 'pending', 'rejected'];

/** India's calendar day today, as UTC midnight (how stay dates are stored). */
const todayUtc = (now = Date.now()) => {
  const d = new Date(now + IST_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/** One rule per tab, shared by the list and the counts. The first four split "all" exactly. */
const viewRules = (T) => ({
  all: { status: { $nin: UNPAID } },
  upcoming: { status: { $in: CONFIRMED }, checkInDate: { $gt: T } },
  staying: { status: { $in: CONFIRMED }, checkInDate: { $lte: T }, checkOutDate: { $gt: T } },
  completed: { $or: [{ status: { $in: DONE } }, { status: { $in: CONFIRMED }, checkInDate: { $lte: T }, checkOutDate: { $lte: T } }] },
  cancelled: { status: { $in: CANCELLED } },
  unpaid: { status: { $in: UNPAID } },
});
const VIEWS = ['all', 'upcoming', 'staying', 'completed', 'cancelled', 'unpaid'];

const stageOf = (b, T) => {
  if (UNPAID.includes(b.status)) return 'unpaid';
  if (CANCELLED.includes(b.status)) return 'cancelled';
  if (DONE.includes(b.status)) return 'completed';
  if (new Date(b.checkInDate) > T) return 'upcoming';
  if (new Date(b.checkOutDate) > T) return 'staying';
  return 'completed';
};

const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  checkin_soonest: { checkInDate: 1, _id: 1 },
  checkin_latest: { checkInDate: -1, _id: -1 },
  amount: { amountPaise: -1, _id: -1 },
};

/** India-time day range [from, to] as Dates; either end may be missing. */
const istDayRange = (from, to) => ({
  start: DATE_RE.test(from || '') ? new Date(new Date(`${from}T00:00:00Z`).getTime() - IST_MS) : null,
  end: DATE_RE.test(to || '') ? new Date(new Date(`${to}T00:00:00Z`).getTime() - IST_MS + DAY) : null,
});

const buildFilter = async (query, q, T) => {
  const rules = viewRules(T);
  const view = VIEWS.includes(query.view) ? query.view : 'all';
  const parts = [];
  // An explicit status (older links) replaces the tab. Searching "all" also
  // finds unpaid attempts, so a payment or order id can always be looked up.
  if (query.status) parts.push({ status: String(query.status) });
  else if (!(view === 'all' && q)) parts.push(rules[view]);

  for (const key of ['listingId', 'guestId', 'hostId']) {
    if (isOid(query[key])) parts.push({ [key]: new mongoose.Types.ObjectId(String(query[key])) });
  }

  // Dates: by stay (any night inside the range) or by when it was booked.
  const by = query.dates === 'stay' ? 'stay' : 'booked';
  if (by === 'stay') {
    if (DATE_RE.test(query.from || '')) parts.push({ checkOutDate: { $gt: new Date(`${query.from}T00:00:00Z`) } });
    if (DATE_RE.test(query.to || '')) parts.push({ checkInDate: { $lte: new Date(`${query.to}T00:00:00Z`) } });
  } else {
    const { start, end } = istDayRange(query.from, query.to);
    if (start || end) parts.push({ createdAt: { ...(start ? { $gte: start } : {}), ...(end ? { $lt: end } : {}) } });
  }

  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    const [people, places] = await Promise.all([
      User.find({ $or: [{ name: rx }, { phone: rx }, { email: rx }, { deletedPhone: rx }, { deletedEmail: rx }] }).select('_id').limit(500).lean(),
      Listing.find({ $or: [{ title: rx }, { city: rx }] }).select('_id').limit(500).lean(),
    ]);
    const personIds = people.map((p) => p._id);
    const or = [
      { guestId: { $in: personIds } },
      { hostId: { $in: personIds } },
      { listingId: { $in: places.map((l) => l._id) } },
      { razorpayPaymentId: rx },
      { razorpayOrderId: rx },
    ];
    if (isOid(q)) or.push({ _id: new mongoose.Types.ObjectId(q) });
    parts.push({ $or: or });
  }
  return { view, filter: parts.length === 1 ? parts[0] : { $and: parts } };
};

const guestName = (g) => (g ? {
  _id: g._id,
  name: g.name || null,
  phone: g.deletedPhone || g.phone || null,
  email: g.deletedEmail || g.email || null,
  deleted: g.status === 'deleted',
  profileImage: g.profileImage || null,
} : null);

/**
 * GET /admin/bookings
 *   view     all (paid bookings) | upcoming | staying | completed | cancelled | unpaid
 *   q        guest or host name/phone/email, listing title or city, booking id, Razorpay id
 *   listingId, guestId, hostId
 *   dates    booked (default) | stay;  from, to  YYYY-MM-DD
 *   sort     newest | oldest | checkin_soonest | checkin_latest | amount
 *   status   older filter: one exact status, replacing the tab
 */
const listBookings = async (req, res) => {
  try {
    const { page, limit, skip, q } = parsePagination(req.query);
    const T = todayUtc();
    const { filter } = await buildFilter(req.query, q, T);
    const sort = SORTS[req.query.sort] || SORTS.newest;

    const [items, total] = await Promise.all([
      Booking.find(filter)
        .select('-razorpaySignature -message -taxSnapshot')
        .populate('listingId', 'title imageUrls city state status')
        .populate('guestId', 'name email phone deletedPhone deletedEmail status profileImage')
        .populate('hostId', 'name phone deletedPhone status')
        .sort(sort).skip(skip).limit(limit).lean(),
      Booking.countDocuments(filter),
    ]);

    // Where the host's money for each booking stands.
    const earnings = items.length ? await HostEarning.find({ bookingId: { $in: items.map((b) => b._id) }, kind: 'booking' })
      .select('bookingId status payableFrom amountPaise').lean() : [];
    const earningBy = new Map(earnings.map((e) => [String(e.bookingId), e]));

    const data = items.map((b) => {
      const p = b.pricing || {};
      const s = p.settlement || {};
      const nights = p.nights || Math.max(1, Math.round((new Date(b.checkOutDate) - new Date(b.checkInDate)) / DAY));
      const e = earningBy.get(String(b._id));
      const g = b.guests || {};
      return {
        _id: b._id,
        status: b.status,
        stage: stageOf(b, T),
        checkInDate: b.checkInDate,
        checkOutDate: b.checkOutDate,
        nights,
        daysToCheckIn: Math.round((new Date(b.checkInDate) - T) / DAY),
        guests: { adults: g.adults || 0, children: g.children || 0, infants: g.infants || 0, pets: g.pets || 0 },
        listing: b.listingId && typeof b.listingId === 'object'
          ? { _id: b.listingId._id, title: b.listingId.title, city: b.listingId.city || null, image: b.listingId.imageUrls?.[0] || null, status: b.listingId.status || null }
          : null,
        guest: b.guestId && typeof b.guestId === 'object' ? guestName(b.guestId) : null,
        host: b.hostId && typeof b.hostId === 'object' ? { _id: b.hostId._id, name: b.hostId.name || null, phone: b.hostId.deletedPhone || b.hostId.phone || null } : null,
        money: {
          paidPaise: p.guestTotalPaise ?? b.amountPaise ?? 0,
          refundedPaise: b.refundAmountPaise || 0,
          refundStatus: b.refundStatus || null,
          // Part of refundedPaise that failed at Razorpay and must be sent again.
          refundOwedPaise: b.refundOwedPaise || 0,
          commissionPaise: (s.settledAt ? s.commissionPaise : p.commissionPaise) ?? null,
          hostPayoutPaise: (s.settledAt ? s.hostPayoutPaise : p.hostPayoutPaise) ?? null,
        },
        payout: e ? { status: e.status, payableFrom: e.payableFrom } : null,
        cancellationReason: b.cancellationReason || null,
        cancelledAt: b.cancelledAt || null,
        razorpayPaymentId: b.razorpayPaymentId || null,
        createdAt: b.createdAt,
      };
    });

    return res.status(200).json({ data, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return serverError(req, res, err);
  }
};

/** GET /admin/bookings/summary — tab counts, today's arrivals and departures, the last 30 days. */
const bookingsSummary = async (req, res) => {
  try {
    const now = Date.now();
    const T = todayUtc(now);
    const rules = viewRules(T);
    const since30 = new Date(now - 30 * DAY);
    const since60 = new Date(now - 60 * DAY);
    const count = (match) => [{ $match: match }, { $count: 'n' }];
    const paid = { status: { $nin: UNPAID } };
    const gross = { $ifNull: ['$pricing.guestTotalPaise', '$amountPaise'] };
    const commission = { $ifNull: [
      { $cond: [{ $ifNull: ['$pricing.settlement.settledAt', false] }, '$pricing.settlement.commissionPaise', '$pricing.commissionPaise'] },
      0,
    ] };

    const [r] = await Booking.aggregate([
      { $facet: {
        ...Object.fromEntries(VIEWS.map((v) => [`view_${v}`, count(rules[v])])),
        // A one-day range: bookings stored before dates were fixed to midnight aren't exactly T.
        checkInsToday: count({ status: { $in: CONFIRMED }, checkInDate: { $gte: T, $lt: new Date(T.getTime() + DAY) } }),
        checkOutsToday: count({ status: { $in: [...CONFIRMED, ...DONE] }, checkOutDate: { $gte: T, $lt: new Date(T.getTime() + DAY) } }),
        checkInsNext7: count({ status: { $in: CONFIRMED }, checkInDate: { $gte: new Date(T.getTime() + DAY), $lt: new Date(T.getTime() + 8 * DAY) } }),
        // Failed, or still not processed two days after it was started (fresh ones are normal).
        refundsStuck: count({ $or: [
          { refundStatus: 'failed' },
          { refundStatus: { $in: ['pending', 'initiated'] }, updatedAt: { $lt: new Date(now - 2 * DAY) } },
        ] }),
        last30: [
          { $match: { ...paid, createdAt: { $gte: since30 } } },
          { $group: { _id: null, n: { $sum: 1 }, gross: { $sum: gross }, refunded: { $sum: { $ifNull: ['$refundAmountPaise', 0] } }, commission: { $sum: commission } } },
        ],
        prev30: [
          { $match: { ...paid, createdAt: { $gte: since60, $lt: since30 } } },
          { $group: { _id: null, n: { $sum: 1 }, gross: { $sum: gross } } },
        ],
        attempts30: count({ createdAt: { $gte: since30 } }),
        daily: [
          { $match: { ...paid, createdAt: { $gte: since30 } } },
          { $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } },
            n: { $sum: 1 },
            gross: { $sum: gross },
          } },
        ],
      } },
    ]);

    const n = (key) => r[key]?.[0]?.n || 0;
    const l30 = r.last30[0] || { n: 0, gross: 0, refunded: 0, commission: 0 };
    const p30 = r.prev30[0] || { n: 0, gross: 0 };
    const byDay = new Map(r.daily.map((d) => [d._id, d]));
    const daily = Array.from({ length: 30 }, (_, i) => {
      const date = new Date(now + IST_MS - (29 - i) * DAY).toISOString().slice(0, 10);
      const d = byDay.get(date);
      return { date, count: d?.n || 0, grossPaise: d?.gross || 0 };
    });

    return res.status(200).json({
      data: {
        views: Object.fromEntries(VIEWS.map((v) => [v, n(`view_${v}`)])),
        today: { checkIns: n('checkInsToday'), checkOuts: n('checkOutsToday'), checkInsNext7Days: n('checkInsNext7') },
        last30Days: {
          bookings: l30.n,
          grossPaise: l30.gross,
          refundedPaise: l30.refunded,
          commissionPaise: l30.commission,
          attempts: n('attempts30'),
        },
        previous30Days: { bookings: p30.n, grossPaise: p30.gross },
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

/** What the detail page gets of the booking itself (no signature). */
const BOOKING_FIELDS = [
  '_id', 'status', 'listingId', 'guestId', 'hostId', 'checkInDate', 'checkOutDate', 'guests', 'message',
  'amountPaise', 'subtotalPaise', 'taxPaise', 'serviceFeePaise', 'currency', 'taxSnapshot', 'invoices', 'pricing',
  'razorpayOrderId', 'razorpayPaymentId', 'cancellationPolicy', 'cancellationTerms', 'confirmedAt', 'cancelledAt', 'expiresAt',
  'cancellationReason', 'cancelledByAdminId', 'refundAmountPaise', 'refundOwedPaise', 'platformBorneRefundPaise', 'refundStatus', 'razorpayRefundId',
  'rejectionReason', 'completedAt', 'createdAt', 'updatedAt',
].join(' ');

/** Statuses the cancel endpoint accepts (services/bookingLifecycle.service.js). */
const CANCEL_PAID = ['confirmed', 'accepted'];
const CANCEL_UNPAID = ['pending_payment', 'pending'];

const HISTORY_LABEL = {
  'booking.cancel': 'Cancelled the booking',
  'payment.refund': 'Refunded the guest',
  'payment.refund_outside': 'Paid a failed refund outside Razorpay',
};
const REFUND_MODE_LABEL = { full: 'full refund', policy: 'refund as per policy', none: 'no refund' };

const person = (u) => (u && typeof u === 'object' ? {
  _id: u._id,
  name: u.name || null,
  // A deleted account's contact details are replaced with placeholders; show the originals.
  phone: u.deletedPhone || u.phone || null,
  email: u.deletedEmail || (u.status === 'deleted' ? null : u.email) || null,
  deleted: u.status === 'deleted',
  suspended: u.status === 'suspended',
  profileImage: u.profileImage || null,
  kycVerified: u.aadhaar === true && u.face === true,
  memberSince: u.createdAt || null,
} : null);

/** A refund is stuck when it failed, or is still not processed two days after it started. */
const refundStuck = (b, payment, now = Date.now()) => {
  if (b.refundStatus === 'failed') return true;
  if (!['pending', 'initiated'].includes(b.refundStatus)) return false;
  // The payment record already shows every refund processed (the webhook may lag).
  const refunds = payment?.refunds || [];
  if (refunds.length && refunds.every((r) => r.status === 'processed')) return false;
  return new Date(b.cancelledAt || b.updatedAt).getTime() < now - 2 * DAY;
};

/**
 * GET /admin/bookings/:id — the booking plus:
 *   stage, nights, daysToCheckIn   where the stay is (as on the list)
 *   listing, guest, host           tidy objects; a deleted account shows its original contact
 *   payment                        the Razorpay payment record and its refunds
 *   earnings                       the host's money for this booking and the payout it is in
 *   review                         the guest's review of the listing (one per guest and listing)
 *   cancel                         whether it can be cancelled, and what each refund choice
 *                                  would refund and leave the host, if cancelled now
 *   history                        admin actions (super_admin and admin only)
 */
const getBookingAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const booking = await Booking.findById(id).select(BOOKING_FIELDS).lean();
    if (!booking) return res.status(404).json({ message: 'booking not found' });

    const now = new Date();
    const T = todayUtc(now.getTime());
    const userFields = 'name email phone deletedPhone deletedEmail status profileImage aadhaar face createdAt';

    const [listing, guest, host, payments, earningLines, review, guestStats, cancelledBy] = await Promise.all([
      booking.listingId ? Listing.findById(booking.listingId).select('title city state imageUrls status hostSubActiveUntil hostId').lean() : null,
      booking.guestId ? User.findById(booking.guestId).select(userFields).lean() : null,
      booking.hostId ? User.findById(booking.hostId).select(userFields).lean() : null,
      Payment.find({ $or: [
        { bookingId: booking._id },
        ...(booking.razorpayPaymentId ? [{ razorpayPaymentId: booking.razorpayPaymentId }] : []),
      ] }).select('status amount refundedAmount refunds capturedAt razorpayPaymentId razorpayOrderId failureReason createdAt').sort({ createdAt: -1 }).lean(),
      HostEarning.find({ bookingId: booking._id }).populate('payoutId', 'status reference paidAt amountPaise').sort({ createdAt: 1 }).lean(),
      booking.guestId && booking.listingId
        ? Feedback.findOne({ user: booking.guestId, listing: booking.listingId }).select('rating reviewText createdAt').lean()
        : null,
      booking.guestId ? Booking.aggregate([
        { $match: { guestId: booking.guestId, status: { $nin: UNPAID } } },
        { $group: {
          _id: null,
          bookings: { $sum: 1 },
          // Cancelled by the guest (an admin cancellation or an automatic refund isn't held against them).
          cancelledByGuest: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['cancelled', 'cancelled_by_guest']] }, { $ne: ['$cancellationReason', 'dates_unavailable'] }] }, 1, 0] } },
          completed: { $sum: { $cond: [{ $or: [
            { $in: ['$status', DONE] },
            { $and: [{ $in: ['$status', CONFIRMED] }, { $lte: ['$checkOutDate', T] }] },
          ] }, 1, 0] } },
        } },
      ]) : [],
      booking.cancelledByAdminId ? Admin.findById(booking.cancelledByAdminId).select('email name').lean() : null,
    ]);

    // Older bookings don't record the host: fall back to the listing's current owner.
    let hostDoc = host;
    let hostSource = host ? 'booking' : null;
    if (!host && listing?.hostId) {
      hostDoc = await User.findById(listing.hostId).select(userFields).lean();
      hostSource = hostDoc ? 'listing' : 'listing_owner_missing';
    }

    // The payment that took the guest's money, if any.
    const payment = payments.find((p) => p.razorpayPaymentId && p.razorpayPaymentId === booking.razorpayPaymentId)
      || payments.find((p) => ['captured', 'refunded', 'partially_refunded'].includes(p.status))
      || payments[0] || null;

    const isAdminRole = ['super_admin', 'admin'].includes(req.admin?.role);
    const history = isAdminRole ? await AuditLog.find({ $or: [
      { 'target.model': 'Booking', 'target.id': booking._id },
      ...(payments.length ? [{ 'target.model': 'Payment', 'target.id': { $in: payments.map((p) => p._id) } }] : []),
    ] }).sort({ createdAt: -1 }).limit(20).lean() : null;

    // Cancel: allowed in the same states the cancel endpoint accepts. For a
    // paid booking, preview each refund choice with the real cancel maths.
    const paid = CANCEL_PAID.includes(booking.status);
    const allowed = paid || CANCEL_UNPAID.includes(booking.status);
    const bookingLine = earningLines.find((e) => e.kind === 'booking');
    const options = paid ? Object.fromEntries(['full', 'policy', 'none'].map((mode) => {
      const { refundPaise, alreadyRefunded, policy } = bookingLifecycle.previewRefund(booking, { refundMode: mode, at: now });
      const settlement = bookingLifecycle.settlementFor(booking, alreadyRefunded + refundPaise, now);
      return [mode, {
        refundPaise,
        hostPayoutPaise: settlement ? settlement.hostPayoutPaise : null,
        ...(mode === 'policy' ? {
          refundFraction: policy.refundFraction,
          hoursBeforeCheckIn: policy.hoursBeforeCheckIn,
        } : {}),
      }];
    })) : null;
    const stage = stageOf(booking, T);

    const nights = booking.pricing?.nights
      || Math.max(1, Math.round((new Date(booking.checkOutDate) - new Date(booking.checkInDate)) / DAY));
    const gs = guestStats[0] || {};

    return res.status(200).json({
      data: {
        booking: {
          ...booking,
          listingId: booking.listingId ? String(booking.listingId) : null,
          guestId: booking.guestId ? String(booking.guestId) : null,
          hostId: booking.hostId ? String(booking.hostId) : undefined,
        },
        stage,
        nights,
        daysToCheckIn: Math.round((new Date(booking.checkInDate) - T) / DAY),
        listing: listing ? {
          _id: listing._id,
          title: listing.title || null,
          city: listing.city || null,
          state: listing.state || null,
          image: listing.imageUrls?.[0] || null,
          status: listing.status || null,
        } : null,
        guest: guest ? {
          ...person(guest),
          history: { bookings: gs.bookings || 0, completed: gs.completed || 0, cancelledByGuest: gs.cancelledByGuest || 0 },
        } : null,
        host: person(hostDoc),
        // booking: recorded on the booking; listing: not recorded, this is the listing's current owner;
        // listing_owner_missing: not recorded, and the listing's owner account no longer exists.
        hostSource,
        payment: payment ? {
          _id: payment._id,
          status: payment.status,
          amountPaise: payment.amount || 0,
          refundedPaise: payment.refundedAmount || 0,
          capturedAt: payment.capturedAt || null,
          razorpayPaymentId: payment.razorpayPaymentId || null,
          failureReason: payment.failureReason || null,
          createdAt: payment.createdAt,
          refunds: (payment.refunds || []).map((r) => ({
            refundId: r.refundId || null,
            amountPaise: r.amount || 0,
            status: r.status || null,
            reason: r.reason || null,
            at: r.createdAt || null,
            byAdmin: !!r.processedByAdminId,
          })),
        } : null,
        attempts: payments.length,
        earnings: earningLines.map((e) => ({
          _id: e._id,
          kind: e.kind,
          amountPaise: e.amountPaise,
          status: e.status,
          payableFrom: e.payableFrom,
          note: e.note || null,
          payout: e.payoutId && typeof e.payoutId === 'object'
            ? { _id: e.payoutId._id, status: e.payoutId.status, reference: e.payoutId.reference || null, paidAt: e.payoutId.paidAt || null }
            : null,
        })),
        review: review ? { _id: review._id, rating: review.rating, reviewText: review.reviewText || '', createdAt: review.createdAt } : null,
        refundNeedsAttention: refundStuck(booking, payment, now.getTime()),
        // The terms this booking was made under (built-in ones, from midnight UTC, for older bookings).
        cancellationTerms: refundPolicy.termsOfBooking(booking),
        cancel: {
          allowed,
          paid,
          // The stay has started or ended: cancelling now is unusual.
          stayStarted: stage === 'staying' || stage === 'completed',
          // The host's line is already in a payout or paid: a smaller share
          // becomes a deduction from their next payout instead.
          earningLocked: !!bookingLine && ['in_payout', 'paid'].includes(bookingLine.status),
          alreadyRefundedPaise: booking.refundAmountPaise || 0,
          options,
        },
        // 'system': paid for dates another guest had just taken, refunded automatically.
        cancelledBy: booking.cancelledByAdminId
          ? { kind: 'admin', email: cancelledBy?.email || null }
          : booking.cancellationReason === 'dates_unavailable' ? { kind: 'system', email: null }
            : CANCELLED.includes(booking.status) ? { kind: 'guest', email: null } : null,
        history: history ? history.map((h) => ({
          _id: h._id,
          action: h.action,
          label: HISTORY_LABEL[h.action] || h.action,
          by: h.actorEmail || null,
          at: h.createdAt,
          reason: h.payload?.reason || null,
          detail: h.action === 'booking.cancel'
            ? `${REFUND_MODE_LABEL[h.payload?.refundMode] || 'refund'}${typeof h.payload?.refundPaise === 'number' ? `: ₹${(h.payload.refundPaise / 100).toLocaleString('en-IN')}` : ''}`
            : h.action === 'payment.refund' && typeof h.payload?.amount === 'number'
              ? `₹${(h.payload.amount / 100).toLocaleString('en-IN')}${h.payload.bearer ? `, paid for by the ${h.payload.bearer}` : ''}`
              : h.action === 'payment.refund_outside' && typeof h.payload?.amount === 'number'
                ? `₹${(h.payload.amount / 100).toLocaleString('en-IN')}, reference ${h.payload.reference || '—'}`
                : null,
        })) : null,
      },
    });
  } catch (err) {
    return serverError(req, res, err);
  }
};

export { listBookings, bookingsSummary, getBookingAdmin, todayUtc, stageOf };
