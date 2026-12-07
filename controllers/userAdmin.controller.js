/**
 * Admin users list: tabs with counts, a summary for the page header, and rows
 * with the facts an admin scans for (KYC steps, host plan, bookings, listings).
 *
 * KYC is judged the way hosting checks it: the `aadhaar` and `face` flags
 * (which admin overrides also set), not the KYC provider's raw status. Rows
 * carry only the fields listed in LIST_FIELDS: no Aadhaar, PAN or selfie data.
 */
import mongoose from 'mongoose';

import User from '../models/user.model.js';
import Booking from '../models/booking.model.js';
import Listing from '../models/listing.model.js';
import settingsService from '../services/settings.service.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

/** Provider states that mean a KYC attempt has started. */
const KYC_STARTED = ['token_generated', 'link_generated', 'permission_granted', 'data_fetched', 'verified'];

const NOT_DELETED = { status: { $ne: 'deleted' } };
const KYC_VERIFIED = { aadhaar: true, face: true };
const KYC_NOT_VERIFIED = { $nor: [KYC_VERIFIED] };
/**
 * A selfie was taken but didn't match (as the KYC review screen judges it),
 * or an admin failed the face step and the person hasn't tried again since.
 */
const FACE_FAILED = { $and: [
  { face: { $ne: true } },
  { $or: [
    { faceMatchPercent: { $gt: 0 } },
    { faceUrl: { $nin: ['', null] } },
    { $and: [
      { 'kycOverrides.face.status': 'failed' },
      { $expr: { $gt: ['$kycOverrides.face.at', { $ifNull: ['$faceStartedAt', new Date(0)] }] } },
    ] },
  ] },
] };
const KYC_FAILED = { $or: [{ 'meonKyc.status': 'failed' }, FACE_FAILED] };

/** One rule per KYC state, shared by filters, tabs and counts. Every user is in exactly one. */
const KYC_RULES = {
  verified: KYC_VERIFIED,
  failed: { $and: [KYC_NOT_VERIFIED, KYC_FAILED] },
  in_progress: { $and: [
    KYC_NOT_VERIFIED,
    { $nor: [KYC_FAILED] },
    { $or: [{ aadhaar: true }, { 'meonKyc.status': { $in: KYC_STARTED } }] },
  ] },
  not_started: { $and: [
    KYC_NOT_VERIFIED,
    { $nor: [KYC_FAILED] },
    { aadhaar: { $ne: true } },
    { 'meonKyc.status': { $nin: KYC_STARTED } },
  ] },
};

/**
 * Tabs. Deleted accounts appear only under "Deleted", except that a search in
 * "All" also finds them (so an old phone number can still be looked up).
 * Hosts keep the guest role, so "Guests" means "not a host".
 */
const VIEW_RULES = {
  all: NOT_DELETED,
  hosts: { $and: [NOT_DELETED, { roles: 'host' }] },
  guests: { $and: [NOT_DELETED, { roles: { $ne: 'host' } }] },
  kyc_in_progress: { $and: [NOT_DELETED, KYC_RULES.in_progress] },
  kyc_failed: { $and: [NOT_DELETED, KYC_RULES.failed] },
  suspended: { status: 'suspended' },
  deleted: { status: 'deleted' },
};
const VIEWS = Object.keys(VIEW_RULES);

/** For the "Needs attention" tile: each person once, even if both apply. */
const ATTENTION = { $and: [NOT_DELETED, { $or: [{ status: 'suspended' }, KYC_RULES.failed] }] };

const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  name: { name: 1, _id: 1 },
};

const LIST_FIELDS = [
  'phone', 'email', 'name', 'dateOfBirth', 'roles', 'status', 'suspendedAt', 'suspensionReason',
  'deletedAt', 'deletedBy', 'deletedPhone', 'deletedEmail', 'profileImage', 'language',
  'aadhaar', 'face', 'faceMatchPercent', 'meonKyc.status', 'meonKyc.lastInitiatedAt', 'faceStartedAt', 'kycOverrides',
  'hostProfile.subscriptionActiveUntil', 'hostProfile.commissionPct', 'createdAt', 'updatedAt',
].join(' ');

/** An admin failed the face step after the person's last attempt. */
const faceFailedByAdminOf = (u) => u.kycOverrides?.face?.status === 'failed'
  && new Date(u.kycOverrides.face.at).getTime() > (u.faceStartedAt ? new Date(u.faceStartedAt).getTime() : 0);
/** True when a selfie was taken and didn't match, or an admin failed the face. `hasSelfie`: faceUrl is set. */
const faceFailedOf = (u, hasSelfie) => u.face !== true && ((u.faceMatchPercent || 0) > 0 || hasSelfie || faceFailedByAdminOf(u));

/** The KYC state of one user, by the same rules as KYC_RULES. */
const kycStateOf = (u, hasSelfie = false) => {
  if (u.aadhaar === true && u.face === true) return 'verified';
  const s = u.meonKyc?.status;
  if (s === 'failed' || faceFailedOf(u, hasSelfie)) return 'failed';
  if (u.aadhaar === true || KYC_STARTED.includes(s)) return 'in_progress';
  return 'not_started';
};

/** Build the list filter from the query: tab, search, and the older role/status/kycStatus params. */
const buildFilter = (query, q) => {
  const view = VIEWS.includes(query.view) ? query.view : 'all';
  const status = ['active', 'suspended', 'deleted'].includes(query.status) ? query.status : '';
  const parts = [];
  if (view === 'all' && (q || status)) {
    // Searching "All" includes deleted accounts, and so does asking for a status.
  } else {
    parts.push(VIEW_RULES[view]);
  }
  if (q) {
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    const or = [{ name: rx }, { email: rx }, { phone: rx }, { deletedPhone: rx }, { deletedEmail: rx }];
    if (isOid(q)) or.push({ _id: new mongoose.Types.ObjectId(q) });
    parts.push({ $or: or });
  }
  if (['guest', 'host', 'admin'].includes(query.role)) parts.push({ roles: query.role });
  if (status) parts.push({ status });
  if (query.kycStatus) parts.push({ 'meonKyc.status': String(query.kycStatus) });
  if (KYC_RULES[query.kyc]) parts.push(KYC_RULES[query.kyc]);
  if (query.plan === 'active') parts.push({ 'hostProfile.subscriptionActiveUntil': { $gt: new Date() } });
  if (query.plan === 'none') {
    parts.push({ roles: 'host' }, { $or: [
      { 'hostProfile.subscriptionActiveUntil': { $exists: false } },
      { 'hostProfile.subscriptionActiveUntil': { $lte: new Date() } },
    ] });
  }
  return { view, filter: parts.length ? { $and: parts } : {} };
};

/**
 * GET /admin/users
 *   view       all | hosts | guests | kyc_in_progress | kyc_failed | suspended | deleted
 *   q          name, email, phone (also old ones of deleted accounts) or user id
 *   kyc        verified | in_progress | failed | not_started
 *   plan       active | none (hosts without an active plan)
 *   role, status, kycStatus   older filters, still accepted
 *   sort       newest | oldest | name
 */
const listUsers = async (req, res) => {
  try {
    const { page, limit, skip, q } = parsePagination(req.query);
    const { filter } = buildFilter(req.query, q);
    const sort = SORTS[req.query.sort] || SORTS.newest;

    let find = User.find(filter).select(LIST_FIELDS).sort(sort);
    // Case-insensitive A–Z only where it is asked for (it bypasses the indexes).
    if (sort === SORTS.name) find = find.collation({ locale: 'en', strength: 2 });
    const [items, total] = await Promise.all([find.skip(skip).limit(limit).lean(), User.countDocuments(filter)]);

    // Activity for this page only.
    const ids = items.map((u) => u._id);
    const [bookings, listings, withSelfie] = ids.length ? await Promise.all([
      Booking.aggregate([
        // Paid bookings only (cancelled ones count: they were booked), not unpaid attempts or declined requests.
        { $match: { guestId: { $in: ids }, status: { $nin: ['pending_payment', 'expired', 'failed', 'pending', 'rejected'] } } },
        { $group: { _id: '$guestId', n: { $sum: 1 }, last: { $max: '$createdAt' } } },
      ]),
      Listing.aggregate([
        { $match: { hostId: { $in: ids } } },
        { $group: { _id: '$hostId', n: { $sum: 1 }, live: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } } } },
      ]),
      // Whether a selfie exists, without sending the selfie itself.
      User.find({ _id: { $in: ids }, faceUrl: { $nin: ['', null] } }).select('_id').lean(),
    ]) : [[], [], []];
    const selfie = new Set(withSelfie.map((u) => String(u._id)));
    const bookingsBy = new Map(bookings.map((b) => [String(b._id), b]));
    const listingsBy = new Map(listings.map((l) => [String(l._id), l]));

    const now = new Date();
    const data = items.map((u) => {
      const b = bookingsBy.get(String(u._id));
      const l = listingsBy.get(String(u._id));
      const planUntil = u.hostProfile?.subscriptionActiveUntil || null;
      const { faceMatchPercent, ...row } = u;
      return {
        ...row,
        kyc: {
          state: kycStateOf(u, selfie.has(String(u._id))),
          aadhaar: u.aadhaar === true,
          face: u.face === true,
          faceFailed: faceFailedOf(u, selfie.has(String(u._id))),
        },
        activity: {
          bookings: b?.n || 0,
          lastBookingAt: b?.last || null,
          listings: l?.n || 0,
          liveListings: l?.live || 0,
        },
        hostPlan: (u.roles || []).includes('host')
          ? { activeUntil: planUntil, active: !!planUntil && new Date(planUntil) > now }
          : null,
      };
    });

    return res.status(200).json({ message: 'Users fetched successfully', data, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/users/summary — tab counts and header numbers. */
const usersSummary = async (req, res) => {
  try {
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;
    const since30 = new Date(now.getTime() - 30 * day);
    const count = (match) => [{ $match: match }, { $count: 'n' }];

    const [result] = await User.aggregate([
      { $facet: {
        ...Object.fromEntries(VIEWS.map((v) => [`view_${v}`, count(VIEW_RULES[v])])),
        ...Object.fromEntries(Object.entries(KYC_RULES).map(([k, rule]) => [`kyc_${k}`, count({ $and: [NOT_DELETED, rule] })])),
        attention: count(ATTENTION),
        hostsWithPlan: count({ $and: [NOT_DELETED, { roles: 'host' }, { 'hostProfile.subscriptionActiveUntil': { $gt: now } }] }),
        new7: count({ createdAt: { $gte: new Date(now.getTime() - 7 * day) } }),
        prev7: count({ createdAt: { $gte: new Date(now.getTime() - 14 * day), $lt: new Date(now.getTime() - 7 * day) } }),
        signups: [
          { $match: { createdAt: { $gte: since30 } } },
          // Days in India time, as the admins read them.
          { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } }, n: { $sum: 1 } } },
        ],
      } },
    ]);

    const n = (key) => result[key]?.[0]?.n || 0;
    const byDay = new Map(result.signups.map((s) => [s._id, s.n]));
    const signups = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(now.getTime() + 5.5 * 60 * 60 * 1000 - (29 - i) * day).toISOString().slice(0, 10);
      return { date: d, count: byDay.get(d) || 0 };
    });
    const settings = await settingsService.get();

    return res.status(200).json({
      data: {
        views: Object.fromEntries(VIEWS.map((v) => [v, n(`view_${v}`)])),
        kyc: Object.fromEntries(Object.keys(KYC_RULES).map((k) => [k, n(`kyc_${k}`)])),
        attention: n('attention'),
        hosts: { total: n('view_hosts'), withActivePlan: n('hostsWithPlan'), planRequired: !!settings.hostPlan.required },
        newUsers: { last7Days: n('new7'), previous7Days: n('prev7') },
        signups,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export { listUsers, usersSummary, kycStateOf, faceFailedByAdminOf, VIEW_RULES, KYC_RULES };
