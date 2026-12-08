/**
 * Admin listings list: tabs that follow what guests can actually see,
 * a review queue with what each listing is missing, and per-listing
 * bookings and ratings. Plus a summary for the page header.
 */
import mongoose from 'mongoose';

import Listing from '../models/listing.model.js';
import User from '../models/user.model.js';
import Booking from '../models/booking.model.js';
import Feedback from '../models/feedback.model.js';
import AuditLog from '../models/auditLog.model.js';
import listingVisibility from '../services/listingVisibility.service.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';

const isOid = (id) => /^[0-9a-f]{24}$/i.test(String(id || ''));
const DAY = 24 * 60 * 60 * 1000;
const PUBLIC = listingVisibility.PUBLIC_STATUSES;
/** Bookings that were paid for (cancelled ones included: they were booked). */
const UNPAID = ['pending_payment', 'expired', 'failed', 'pending', 'rejected'];
/** A listing with fewer photos than this is flagged for review. */
const MIN_PHOTOS = 3;

/**
 * Tabs, one rule each. The last seven split "all" exactly: "live",
 * "hidden_host" and "hidden_no_plan" together are the listings approved for
 * guests, split by whether the host can host and the host plan lets guests
 * see them.
 */
const viewRules = (planRequired, now = new Date()) => {
  const planOk = { hostSubActiveUntil: { $gt: now } };
  const planMissing = { $or: [{ hostSubActiveUntil: { $exists: false } }, { hostSubActiveUntil: null }, { hostSubActiveUntil: { $lte: now } }] };
  // A suspended, deleted or missing host hides the listing first, whatever the plan says.
  const hostOk = { hostInactive: null };
  return {
    all: {},
    review: { status: 'pending_review' },
    live: planRequired ? { $and: [{ status: { $in: PUBLIC } }, hostOk, planOk] } : { $and: [{ status: { $in: PUBLIC } }, hostOk] },
    hidden_host: { $and: [{ status: { $in: PUBLIC } }, { hostInactive: { $ne: null } }] },
    hidden_no_plan: planRequired ? { $and: [{ status: { $in: PUBLIC } }, hostOk, planMissing] } : { _id: null },
    paused: { status: 'paused' },
    rejected: { status: 'rejected' },
    draft: { status: 'draft' },
  };
};
const VIEWS = ['all', 'review', 'live', 'hidden_host', 'hidden_no_plan', 'paused', 'rejected', 'draft'];

const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  waiting: { updatedAt: 1, _id: 1 },            // longest waiting first (review queue)
  price_high: { pricePerNight: -1, _id: -1 },
  price_low: { pricePerNight: 1, _id: 1 },
  title: { title: 1, _id: 1 },
};

/** What a reviewer should look at before approving. */
const missingOf = (l) => {
  const out = [];
  if (!l.propertyProofKey) out.push('property_proof');
  if ((l.imageUrls || []).length < MIN_PHOTOS) out.push('photos');
  if (!l.description || l.description.trim().length < 40) out.push('description');
  const c = l.location?.coordinates;
  if (!Array.isArray(c) || c.length !== 2 || (c[0] === 0 && c[1] === 0)) out.push('location');
  return out;
};

const buildFilter = async (query, q, rules) => {
  const view = VIEWS.includes(query.view) ? query.view : 'all';
  const parts = [];
  // An exact status (older links) replaces the tab.
  if (query.status) parts.push({ status: String(query.status) });
  else if (view !== 'all') parts.push(rules[view]);

  if (isOid(query.hostId)) parts.push({ hostId: new mongoose.Types.ObjectId(String(query.hostId)) });
  if (query.city) parts.push({ city: { $regex: `^${escapeRegex(String(query.city).trim())}$`, $options: 'i' } });
  if (query.state) parts.push({ state: String(query.state) });
  const min = Number(query.minPrice);
  const max = Number(query.maxPrice);
  if (query.minPrice !== undefined && query.minPrice !== '' && Number.isFinite(min)) parts.push({ pricePerNight: { $gte: min } });
  if (query.maxPrice !== undefined && query.maxPrice !== '' && Number.isFinite(max)) parts.push({ pricePerNight: { $lte: max } });
  if (query.missing === 'any') {
    parts.push({ $or: [
      { propertyProofKey: { $in: [null, ''] } },
      { [`imageUrls.${MIN_PHOTOS - 1}`]: { $exists: false } },
    ] });
  }

  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    const hosts = await User.find({ $or: [{ name: rx }, { phone: rx }, { email: rx }] }).select('_id').limit(500).lean();
    const or = [{ title: rx }, { city: rx }, { state: rx }, { address: rx }, { pincode: rx }, { hostId: { $in: hosts.map((h) => h._id) } }];
    if (isOid(q)) or.push({ _id: new mongoose.Types.ObjectId(q) });
    parts.push({ $or: or });
  }
  return parts.length === 0 ? {} : parts.length === 1 ? parts[0] : { $and: parts };
};

/**
 * GET /admin/listings
 *   view     all | review | live | hidden_host | hidden_no_plan | paused | rejected | draft
 *   q        title, city, state, address, pincode, host name/phone/email, or listing id
 *   hostId, city, state, minPrice, maxPrice (rupees a night)
 *   missing  any: listings without a property proof or with fewer than 3 photos
 *   sort     newest | oldest | waiting | price_high | price_low | title
 *   status   older filter: one exact status, replacing the tab
 */
const listListings = async (req, res) => {
  try {
    const { page, limit, skip, q } = parsePagination(req.query);
    const visibility = await listingVisibility.rules();
    const rules = viewRules(visibility.planRequired);
    const filter = await buildFilter(req.query, q, rules);
    const sort = SORTS[req.query.sort] || SORTS.newest;

    let find = Listing.find(filter)
      .select('-houseRules -safetyAndProperty -address')
      .populate('hostId', 'name email phone profileImage status')
      .sort(sort);
    if (sort === SORTS.title) find = find.collation({ locale: 'en', strength: 2 });
    const [items, total] = await Promise.all([find.skip(skip).limit(limit).lean(), Listing.countDocuments(filter)]);

    const ids = items.map((l) => l._id);
    const now = new Date();
    const [bookings, ratings] = ids.length ? await Promise.all([
      Booking.aggregate([
        { $match: { listingId: { $in: ids }, status: { $nin: UNPAID } } },
        { $group: {
          _id: '$listingId',
          n: { $sum: 1 },
          upcoming: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['confirmed', 'accepted']] }, { $gt: ['$checkOutDate', now] }] }, 1, 0] } },
          last: { $max: '$createdAt' },
        } },
      ]),
      Feedback.aggregate([
        { $match: { listing: { $in: ids } } },
        { $group: { _id: '$listing', avg: { $avg: '$rating' }, n: { $sum: 1 } } },
      ]),
    ]) : [[], []];
    const bookingsBy = new Map(bookings.map((b) => [String(b._id), b]));
    const ratingsBy = new Map(ratings.map((r) => [String(r._id), r]));

    const data = items.map((l) => {
      const b = bookingsBy.get(String(l._id));
      const r = ratingsBy.get(String(l._id));
      const host = l.hostId && typeof l.hostId === 'object' ? l.hostId : null;
      const { propertyProofKey, location, ...rest } = l;
      return {
        ...rest,
        hostId: host ? { _id: host._id, name: host.name, email: host.email, phone: host.phone, profileImage: host.profileImage || null, deleted: host.status === 'deleted' } : l.hostId,
        hasPropertyProof: !!propertyProofKey,
        hasLocation: !missingOf(l).includes('location'),
        photoCount: (l.imageUrls || []).length,
        imageUrls: (l.imageUrls || []).slice(0, 4),
        visibleToGuests: visibility.isPublic(l),
        // Why an approved listing is hidden: the host can't host, or (otherwise) the plan.
        hiddenByHost: PUBLIC.includes(l.status) ? (l.hostInactive || null) : null,
        hiddenByPlan: PUBLIC.includes(l.status) && !l.hostInactive && !visibility.isPublic(l),
        // Approving won't make it live: a plan is required and the host has none.
        hostPlanMissing: visibility.planRequired && !(l.hostSubActiveUntil && new Date(l.hostSubActiveUntil) > now),
        missing: missingOf(l),
        stats: {
          bookings: b?.n || 0,
          upcoming: b?.upcoming || 0,
          lastBookedAt: b?.last || null,
          rating: r ? Math.round(r.avg * 10) / 10 : null,
          reviews: r?.n || 0,
        },
      };
    });

    return res.status(200).json({ data, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/listings/summary — tab counts, the review queue, top cities, prices. */
const listingsSummary = async (req, res) => {
  try {
    const visibility = await listingVisibility.rules();
    const rules = viewRules(visibility.planRequired);
    const now = Date.now();
    const count = (match) => [{ $match: match }, { $count: 'n' }];

    const [r] = await Listing.aggregate([
      { $facet: {
        ...Object.fromEntries(VIEWS.map((v) => [`view_${v}`, count(rules[v])])),
        oldestWaiting: [{ $match: rules.review }, { $sort: { updatedAt: 1 } }, { $limit: 1 }, { $project: { updatedAt: 1, title: 1 } }],
        reviewMissingProof: count({ $and: [rules.review, { propertyProofKey: { $in: [null, ''] } }] }),
        new30: count({ createdAt: { $gte: new Date(now - 30 * DAY) } }),
        cities: [
          { $match: rules.live },
          { $group: { _id: { $toLower: { $trim: { input: '$city' } } }, label: { $first: '$city' }, n: { $sum: 1 } } },
          { $sort: { n: -1, _id: 1 } },
          { $limit: 5 },
        ],
        prices: [
          { $match: rules.live },
          { $group: { _id: null, avg: { $avg: '$pricePerNight' }, min: { $min: '$pricePerNight' }, max: { $max: '$pricePerNight' }, all: { $push: '$pricePerNight' } } },
        ],
      } },
    ]);

    const n = (key) => r[key]?.[0]?.n || 0;
    const p = r.prices[0];
    let median = null;
    if (p?.all?.length) {
      const sorted = [...p.all].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      median = sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    }
    const oldest = r.oldestWaiting[0];

    return res.status(200).json({
      data: {
        views: Object.fromEntries(VIEWS.map((v) => [v, n(`view_${v}`)])),
        planRequired: visibility.planRequired,
        review: {
          waiting: n('view_review'),
          oldestWaitingSince: oldest?.updatedAt || null,
          withoutPropertyProof: n('reviewMissingProof'),
        },
        newLast30Days: n('new30'),
        topCities: r.cities.map((c) => ({ city: c.label, count: c.n })),
        livePrices: p ? { median, min: p.min, max: p.max, average: Math.round(p.avg) } : null,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * GET /admin/listings/cities?q=&state= — city suggestions for the filter box.
 * Cities are grouped ignoring case and spaces ("mysore" and "Mysore " are one),
 * shown with their most common spelling. Cities starting with the text come
 * first, then cities containing it; more listings rank higher.
 */
const listingCities = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 50);
    const match = { city: { $type: 'string', $ne: '' } };
    if (req.query.state) match.state = String(req.query.state);
    if (q) match.city = { $regex: escapeRegex(q), $options: 'i' };

    const rows = await Listing.aggregate([
      { $match: match },
      { $project: { key: { $toLower: { $trim: { input: '$city' } } }, city: { $trim: { input: '$city' } }, state: 1 } },
      { $group: { _id: { key: '$key', spelling: '$city' }, n: { $sum: 1 }, states: { $addToSet: '$state' } } },
      // Most used spelling first; on a tie, a capitalised one ("Mysuru" before "mysuru").
      { $sort: { n: -1, '_id.spelling': 1 } },
      { $group: { _id: '$_id.key', city: { $first: '$_id.spelling' }, count: { $sum: '$n' }, states: { $push: '$states' } } },
      { $limit: 200 },
    ]);

    const lower = q.toLowerCase();
    const data = rows
      .map((r) => ({
        // Only ever typed in lowercase: show it in title case.
        city: r.city === r.city.toLowerCase() ? r.city.replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : r.city,
        count: r.count,
        states: [...new Set(r.states.flat().filter(Boolean))].sort(),
        starts: lower ? r._id.startsWith(lower) : true,
      }))
      .sort((a, b) => Number(b.starts) - Number(a.starts) || b.count - a.count || a.city.localeCompare(b.city))
      .slice(0, 8)
      .map(({ starts, ...rest }) => rest);

    return res.status(200).json({ data });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const ACTION_LABEL = {
  'listing.approve': 'Approved',
  'listing.reject': 'Rejected',
  'listing.pause': 'Paused',
  'listing.activate': 'Activated',
  'commission.listing': 'Commission changed',
  'listing.view_property_proof': 'Property proof viewed',
};

/**
 * GET /admin/listings/:id — the listing (same shape the edit form reads) plus:
 *   stats     paid bookings only (unpaid payment attempts left out), money,
 *             nights booked in the last 90 days, ratings and their spread
 *   review    the checks to make before approving, and whether guests see it
 *   host      the owner, with their KYC, plan and other listings
 *   recentBookings, recentReviews, history (admin actions from the audit log)
 */
const getListingAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const listing = await Listing.findById(id)
      .populate('hostId', 'name email phone deletedPhone deletedEmail status profileImage aadhaar face roles createdAt')
      .lean();
    if (!listing) return res.status(404).json({ message: 'listing not found' });

    const oid = new mongoose.Types.ObjectId(id);
    const now = new Date();
    const since90 = new Date(now.getTime() - 90 * DAY);
    const host = listing.hostId && typeof listing.hostId === 'object' ? listing.hostId : null;

    const [money, nights90, ratingRows, recentBookings, recentReviews, history, hostListings, visibility] = await Promise.all([
      Booking.aggregate([
        { $match: { listingId: oid, status: { $nin: UNPAID } } },
        { $group: {
          _id: null,
          bookings: { $sum: 1 },
          upcoming: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['confirmed', 'accepted']] }, { $gt: ['$checkInDate', now] }] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $in: ['$status', ['cancelled', 'cancelled_by_admin', 'cancelled_by_guest']] }, 1, 0] } },
          grossPaise: { $sum: { $ifNull: ['$pricing.guestTotalPaise', '$amountPaise'] } },
          refundedPaise: { $sum: { $ifNull: ['$refundAmountPaise', 0] } },
          commissionPaise: { $sum: { $ifNull: [
            { $cond: [{ $ifNull: ['$pricing.settlement.settledAt', false] }, '$pricing.settlement.commissionPaise', '$pricing.commissionPaise'] }, 0] } },
          lastBookedAt: { $max: '$createdAt' },
        } },
      ]),
      // Nights stayed or booked in the last 90 days (cancelled stays left out).
      Booking.aggregate([
        { $match: { listingId: oid, status: { $in: ['confirmed', 'accepted', 'completed'] }, checkOutDate: { $gt: since90 }, checkInDate: { $lt: now } } },
        { $project: { nights: { $divide: [{ $subtract: [{ $min: ['$checkOutDate', now] }, { $max: ['$checkInDate', since90] }] }, DAY] } } },
        { $group: { _id: null, nights: { $sum: '$nights' } } },
      ]),
      Feedback.aggregate([{ $match: { listing: oid } }, { $group: { _id: '$rating', n: { $sum: 1 } } }]),
      Booking.find({ listingId: oid, status: { $nin: UNPAID } })
        .select('guestId checkInDate checkOutDate status amountPaise pricing.guestTotalPaise pricing.nights refundAmountPaise createdAt')
        .populate('guestId', 'name phone deletedPhone status')
        .sort({ createdAt: -1 }).limit(5).lean(),
      Feedback.find({ listing: oid }).populate('user', 'name status').sort({ createdAt: -1 }).limit(3).lean(),
      AuditLog.find({ 'target.model': 'Listing', 'target.id': oid }).sort({ createdAt: -1 }).limit(15).lean(),
      host ? Listing.aggregate([
        { $match: { hostId: host._id } },
        { $group: { _id: '$status', n: { $sum: 1 } } },
      ]) : [],
      listingVisibility.rules(),
    ]);

    const m = money[0] || {};
    const totalReviews = ratingRows.reduce((s, r) => s + r.n, 0);
    const avgRating = totalReviews ? ratingRows.reduce((s, r) => s + r._id * r.n, 0) / totalReviews : 0;
    const planActive = !!(listing.hostSubActiveUntil && new Date(listing.hostSubActiveUntil) > now);
    const missing = missingOf(listing);
    const hostKycDone = !!(host && host.aadhaar === true && host.face === true);

    return res.status(200).json({
      data: {
        listing,
        stats: {
          bookings: m.bookings || 0,
          upcoming: m.upcoming || 0,
          cancelled: m.cancelled || 0,
          grossPaise: m.grossPaise || 0,
          refundedPaise: m.refundedPaise || 0,
          commissionPaise: m.commissionPaise || 0,
          lastBookedAt: m.lastBookedAt || null,
          nightsLast90Days: Math.round(nights90[0]?.nights || 0),
          avgRating,
          totalReviews,
          ratingCounts: [5, 4, 3, 2, 1].map((r) => ({ rating: r, count: ratingRows.find((x) => x._id === r)?.n || 0 })),
        },
        review: {
          checks: [
            { key: 'property_proof', ok: !missing.includes('property_proof') },
            { key: 'photos', ok: !missing.includes('photos'), detail: `${(listing.imageUrls || []).length} photo${(listing.imageUrls || []).length === 1 ? '' : 's'}` },
            { key: 'description', ok: !missing.includes('description'), detail: `${(listing.description || '').trim().length} characters` },
            { key: 'location', ok: !missing.includes('location') },
            // Approving a listing whose owner can't host makes no sense.
            { key: 'host_account', ok: !!host && host.status === 'active', detail: !host ? 'missing' : host.status },
            ...(host ? [{ key: 'host_kyc', ok: hostKycDone }] : []),
            ...(visibility.planRequired ? [{ key: 'host_plan', ok: planActive }] : []),
          ],
          visibleToGuests: visibility.isPublic(listing),
          hiddenByHost: PUBLIC.includes(listing.status) ? (listing.hostInactive || null) : null,
          hiddenByPlan: PUBLIC.includes(listing.status) && !listing.hostInactive && !visibility.isPublic(listing),
          hostPlanMissing: visibility.planRequired && !planActive,
          planRequired: visibility.planRequired,
          // The owner's account. Suspending or deleting it hides the listing (hiddenByHost).
          hostAccount: !host ? 'missing' : host.status === 'active' ? 'active' : host.status,
        },
        host: host ? {
          _id: host._id,
          name: host.name || null,
          // A deleted account's contact details are replaced with placeholders; show the originals.
          phone: host.deletedPhone || host.phone || null,
          email: host.deletedEmail || (host.status === 'deleted' ? null : host.email) || null,
          deleted: host.status === 'deleted',
          suspended: host.status === 'suspended',
          profileImage: host.profileImage || null,
          kycVerified: hostKycDone,
          memberSince: host.createdAt || null,
          listings: Object.fromEntries(hostListings.map((h) => [h._id, h.n])),
        } : null,
        recentBookings: recentBookings.map((b) => ({
          _id: b._id,
          status: b.status,
          checkInDate: b.checkInDate,
          checkOutDate: b.checkOutDate,
          nights: b.pricing?.nights || Math.max(1, Math.round((new Date(b.checkOutDate) - new Date(b.checkInDate)) / DAY)),
          paidPaise: b.pricing?.guestTotalPaise ?? b.amountPaise ?? 0,
          refundedPaise: b.refundAmountPaise || 0,
          guest: b.guestId && typeof b.guestId === 'object'
            ? { _id: b.guestId._id, name: b.guestId.name || null, phone: b.guestId.deletedPhone || b.guestId.phone || null }
            : null,
          createdAt: b.createdAt,
        })),
        recentReviews: recentReviews.map((f) => ({
          _id: f._id,
          rating: f.rating,
          reviewText: f.reviewText || '',
          createdAt: f.createdAt || f._id.getTimestamp(),
          reviewer: f.user && typeof f.user === 'object' && f.user.status !== 'deleted' ? { _id: f.user._id, name: f.user.name || null } : null,
        })),
        // The audit log is for these roles only (as on the Audit logs page).
        history: !['super_admin', 'admin'].includes(req.admin?.role) ? null : history.map((h) => ({
          _id: h._id,
          action: h.action,
          label: ACTION_LABEL[h.action] || h.action,
          by: h.actorEmail || null,
          at: h.createdAt,
          reason: h.payload?.reason || null,
          detail: h.action === 'commission.listing' && h.payload
            ? (h.payload.to === null || h.payload.to === undefined ? 'Back to the default rate' : `Set to ${h.payload.to}%`)
            : null,
        })),
        createdBy: listing.createdByAdminId ? 'admin' : 'host',
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export { listListings, listingsSummary, listingCities, getListingAdmin, viewRules, missingOf };
