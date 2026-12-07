/**
 * Admin review moderation: a searchable, enriched list of guest reviews, a
 * summary for the page header, and deletion with a recorded reason.
 *
 * Each review is checked against bookings and the listing's owner:
 *   verifiedStay  the reviewer has a stay at the listing that is over (the same
 *                 rule guests must meet to post a review)
 *   ownListing    the reviewer is the listing's host
 *   reviewerGone  the reviewer's account no longer exists
 */
import mongoose from 'mongoose';

import Feedback from '../models/feedback.model.js';
import { writeAudit } from '../utils/auditLogger.js';
import { parsePagination, buildPaginationMeta } from '../utils/pagination.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const STAY_STATUSES = ['confirmed', 'accepted', 'completed'];
const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  lowest: { rating: 1, createdAt: -1 },
  highest: { rating: -1, createdAt: -1 },
};
const FLAGS = ['attention', 'no_stay', 'own_listing', 'low', 'no_text', 'reviewer_gone'];

/** Pipeline stages that attach the listing, reviewer and stay facts. */
const enrichStages = (now = new Date()) => [
  { $lookup: { from: 'listings', localField: 'listing', foreignField: '_id', as: 'listingDoc',
    pipeline: [{ $project: { title: 1, city: 1, state: 1, hostId: 1, status: 1, image: { $arrayElemAt: ['$imageUrls', 0] } } }] } },
  { $lookup: { from: 'users', localField: 'user', foreignField: '_id', as: 'userDoc',
    pipeline: [{ $project: { name: 1, phone: 1, email: 1, status: 1, roles: 1 } }] } },
  { $lookup: {
    from: 'bookings',
    let: { u: '$user', l: '$listing' },
    pipeline: [
      { $match: {
        $expr: { $and: [{ $eq: ['$guestId', '$$u'] }, { $eq: ['$listingId', '$$l'] }] },
        $or: [{ status: 'completed' }, { status: { $in: STAY_STATUSES }, checkOutDate: { $lte: now } }],
      } },
      { $sort: { checkInDate: -1 } },
      { $limit: 1 },
      { $project: { checkInDate: 1, checkOutDate: 1, status: 1 } },
    ],
    as: 'stay',
  } },
  { $addFields: {
    listingDoc: { $arrayElemAt: ['$listingDoc', 0] },
    userDoc: { $arrayElemAt: ['$userDoc', 0] },
    stay: { $arrayElemAt: ['$stay', 0] },
  } },
  { $addFields: {
    verifiedStay: { $gt: ['$stay', null] },
    ownListing: { $and: [{ $gt: ['$listingDoc.hostId', null] }, { $eq: ['$listingDoc.hostId', '$user'] }] },
    reviewerGone: { $or: [{ $eq: [{ $ifNull: ['$userDoc', null] }, null] }, { $eq: ['$userDoc.status', 'deleted'] }] },
    hasText: { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ['$reviewText', ''] } } } }, 0] },
  } },
];

const flagMatch = (flag) => {
  switch (flag) {
    case 'no_stay': return { verifiedStay: false };
    case 'own_listing': return { ownListing: true };
    case 'low': return { rating: { $lte: 2 } };
    case 'no_text': return { hasText: false };
    case 'reviewer_gone': return { reviewerGone: true };
    case 'attention': return { $or: [{ verifiedStay: false }, { ownListing: true }, { rating: { $lte: 2 } }, { reviewerGone: true }] };
    default: return null;
  }
};

const shape = (d) => ({
  _id: d._id,
  rating: d.rating,
  reviewText: d.reviewText || '',
  createdAt: d.createdAt || d._id.getTimestamp(),
  listing: d.listingDoc
    ? { _id: d.listingDoc._id, title: d.listingDoc.title, city: d.listingDoc.city || null, state: d.listingDoc.state || null,
      image: d.listingDoc.image || null, status: d.listingDoc.status || null }
    : null,
  reviewer: d.userDoc && d.userDoc.status !== 'deleted'
    ? { _id: d.userDoc._id, name: d.userDoc.name || null, phone: d.userDoc.phone || null, email: d.userDoc.email || null,
      isHost: (d.userDoc.roles || []).includes('host') }
    : null,
  stay: d.stay ? { checkInDate: d.stay.checkInDate, checkOutDate: d.stay.checkOutDate, status: d.stay.status } : null,
  flags: { verifiedStay: !!d.verifiedStay, ownListing: !!d.ownListing, reviewerGone: !!d.reviewerGone, noText: !d.hasText },
});

/**
 * GET /admin/feedbacks
 *   q            words in the review text
 *   listing      listing id, or words in the listing title
 *   reviewer     user id, or name / phone / email
 *   ratings      e.g. "1,2"
 *   flag         attention | no_stay | own_listing | low | no_text | reviewer_gone
 *   from, to     posted date range (YYYY-MM-DD)
 *   sort         newest | oldest | lowest | highest
 */
const listFeedbacks = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const base = {};
    const q = String(req.query.q || '').trim();
    if (q) base.reviewText = { $regex: escapeRegex(q), $options: 'i' };

    const ratings = String(req.query.ratings || '').split(',').map(Number).filter((n) => n >= 1 && n <= 5);
    if (ratings.length) base.rating = { $in: ratings };

    const dateRange = {};
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || ''))) dateRange.$gte = new Date(`${req.query.from}T00:00:00+05:30`);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || ''))) dateRange.$lt = new Date(new Date(`${req.query.to}T00:00:00+05:30`).getTime() + 86400e3);
    if (Object.keys(dateRange).length) base.createdAt = dateRange;

    const listingQ = String(req.query.listing || '').trim();
    if (listingQ && isOid(listingQ)) base.listing = new mongoose.Types.ObjectId(listingQ);
    const reviewerQ = String(req.query.reviewer || '').trim();
    if (reviewerQ && isOid(reviewerQ)) base.user = new mongoose.Types.ObjectId(reviewerQ);

    const after = [];
    if (listingQ && !isOid(listingQ)) after.push({ 'listingDoc.title': { $regex: escapeRegex(listingQ), $options: 'i' } });
    if (reviewerQ && !isOid(reviewerQ)) {
      const rx = { $regex: escapeRegex(reviewerQ), $options: 'i' };
      after.push({ $or: [{ 'userDoc.name': rx }, { 'userDoc.phone': rx }, { 'userDoc.email': rx }] });
    }
    const flag = FLAGS.includes(req.query.flag) ? flagMatch(req.query.flag) : null;
    if (flag) after.push(flag);

    const sort = SORTS[req.query.sort] || SORTS.newest;

    const [result] = await Feedback.aggregate([
      { $match: base },
      ...enrichStages(),
      ...(after.length ? [{ $match: { $and: after } }] : []),
      { $facet: {
        items: [{ $sort: sort }, { $skip: skip }, { $limit: limit }],
        total: [{ $count: 'n' }],
      } },
    ]);

    const total = result.total[0]?.n || 0;
    return res.status(200).json({ data: result.items.map(shape), pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/feedbacks/summary — numbers for the page header. */
const feedbackSummary = async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 86400e3);
    const [result] = await Feedback.aggregate([
      ...enrichStages(),
      { $facet: {
        overall: [{ $group: { _id: null, total: { $sum: 1 }, avg: { $avg: '$rating' } } }],
        byRating: [{ $group: { _id: '$rating', n: { $sum: 1 } } }],
        last30: [{ $match: { createdAt: { $gte: since } } }, { $group: { _id: null, n: { $sum: 1 }, avg: { $avg: '$rating' } } }],
        flags: [{ $group: {
          _id: null,
          noStay: { $sum: { $cond: ['$verifiedStay', 0, 1] } },
          ownListing: { $sum: { $cond: ['$ownListing', 1, 0] } },
          low: { $sum: { $cond: [{ $lte: ['$rating', 2] }, 1, 0] } },
          noText: { $sum: { $cond: ['$hasText', 0, 1] } },
          reviewerGone: { $sum: { $cond: ['$reviewerGone', 1, 0] } },
          attention: { $sum: { $cond: [{ $or: [{ $not: ['$verifiedStay'] }, '$ownListing', { $lte: ['$rating', 2] }, '$reviewerGone'] }, 1, 0] } },
        } }],
      } },
    ]);

    const overall = result.overall[0] || { total: 0, avg: null };
    const distribution = [5, 4, 3, 2, 1].map((r) => ({ rating: r, count: result.byRating.find((b) => b._id === r)?.n || 0 }));
    const f = result.flags[0] || {};
    return res.status(200).json({
      data: {
        total: overall.total,
        averageRating: overall.avg === null ? null : Math.round(overall.avg * 10) / 10,
        distribution,
        last30Days: { count: result.last30[0]?.n || 0, averageRating: result.last30[0]?.avg ? Math.round(result.last30[0].avg * 10) / 10 : null },
        flags: {
          attention: f.attention || 0,
          noStay: f.noStay || 0,
          ownListing: f.ownListing || 0,
          low: f.low || 0,
          noText: f.noText || 0,
          reviewerGone: f.reviewerGone || 0,
        },
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * DELETE /admin/feedbacks/:id { reason } — removes a review. The review's
 * content is kept in the audit log, so the decision can be checked later.
 */
const deleteFeedback = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) return res.status(422).json({ message: 'reason is required' });

    const fb = await Feedback.findByIdAndDelete(id).lean();
    if (!fb) return res.status(404).json({ message: 'feedback not found' });
    await writeAudit(req, {
      action: 'feedback.delete',
      target: { model: 'Feedback', id },
      payload: { reason, rating: fb.rating, reviewText: fb.reviewText, listing: String(fb.listing), user: String(fb.user), postedAt: fb.createdAt },
    });
    return res.status(200).json({ message: 'deleted', data: { _id: fb._id } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export { listFeedbacks, feedbackSummary, deleteFeedback };
