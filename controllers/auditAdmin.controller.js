/**
 * Admin audit log: the list (with readable target names) and a summary for the
 * page's cards, category chips and admin picker.
 *
 * Every category and risk rule is defined once here and used by both the list
 * and the summary, so a chip's count always equals what the list shows.
 */
import mongoose from 'mongoose';

import AuditLog from '../models/auditLog.model.js';
import Admin from '../models/admin.model.js';
import User from '../models/user.model.js';
import Listing from '../models/listing.model.js';
import Booking from '../models/booking.model.js';
import Payment from '../models/payment.model.js';
import Payout from '../models/payout.model.js';
import FeaturedArea from '../models/featured.model.js';
import Suggestion from '../models/suggestion.model.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';

const isOid = (id) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id) && /^[a-f0-9]{24}$/i.test(id);
const oid = (id) => new mongoose.Types.ObjectId(id);

/* -------------------------------------------------------------------------- */
/* Rules                                                                      */
/* -------------------------------------------------------------------------- */

export const CATEGORY_ACTIONS = {
  people: [
    'user.update', 'user.suspend', 'user.activate', 'user.delete',
    'host.create', 'host.update', 'user.upgrade_to_host', 'user.downgrade_from_host',
    'subscription.grant', 'subscription.revoke', 'commission.host',
    'payout_account.verify', 'payout_account.unverify', 'kyc.override',
  ],
  listings: [
    'listing.approve', 'listing.reject', 'listing.pause', 'listing.activate', 'commission.listing',
    'listing.create', 'listing.update', 'listing.delete',
  ],
  money: ['booking.cancel', 'payment.refund', 'payout.create', 'payout.mark_paid', 'payout.cancel'],
  data: ['host_tax_profile.reveal', 'kyc.view_documents', 'listing.view_property_proof', 'report.download', 'payout.export'],
  content: [
    'featured.create', 'featured.update', 'featured.delete', 'featured.reorder',
    'suggestion.create', 'suggestion.update', 'suggestion.delete', 'suggestion.reorder', 'suggestion.bulk',
    'feedback.delete',
  ],
  platform: ['settings.update'],
  admins: ['admin.create', 'admin.update', 'admin.delete', 'admin.self.update', 'admin.sessions_revoked'],
};
const CATEGORY_KEYS = [...Object.keys(CATEGORY_ACTIONS), 'other'];
const KNOWN_ACTIONS = Object.values(CATEGORY_ACTIONS).flat();

/** Personal or confidential data was shown or downloaded. */
export const SENSITIVE_ACTIONS = CATEGORY_ACTIONS.data;

/** Removes, cancels, refunds or blocks something. */
export const DESTRUCTIVE_ACTIONS = [
  'user.delete', 'user.suspend', 'user.downgrade_from_host', 'admin.delete',
  'listing.reject', 'listing.delete', 'booking.cancel', 'payment.refund', 'payout.cancel',
  'subscription.revoke', 'feedback.delete', 'featured.delete', 'suggestion.delete',
];

const categoryOf = (action) =>
  Object.keys(CATEGORY_ACTIONS).find((k) => CATEGORY_ACTIONS[k].includes(action)) || 'other';
const riskOf = (action) =>
  SENSITIVE_ACTIONS.includes(action) ? 'sensitive' : DESTRUCTIVE_ACTIONS.includes(action) ? 'destructive' : null;

const categoryMatch = (key) =>
  key === 'other' ? { action: { $nin: KNOWN_ACTIONS } } : { action: { $in: CATEGORY_ACTIONS[key] || [] } };

/* -------------------------------------------------------------------------- */
/* Filters                                                                    */
/* -------------------------------------------------------------------------- */

const IST_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;

/** Start of an India calendar day ("2026-12-07"), as a UTC instant. */
const istDayStart = (ymd) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) - IST_MS);
};

/** Today's India midnight. */
const istToday = () => {
  const shifted = new Date(Date.now() + IST_MS);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - IST_MS);
};

/**
 * Filters shared by the list and the summary. `from` and `to` are India
 * calendar dates and both are inclusive; a full ISO time is used as given.
 */
const buildFilter = async (q, { withCategory = true } = {}) => {
  const and = [];
  if (isOid(q.actorAdminId)) and.push({ actorAdminId: oid(q.actorAdminId) });
  if (q.action) and.push({ action: String(q.action) });
  if (q.targetModel) and.push({ 'target.model': String(q.targetModel) });
  if (isOid(q.targetId)) and.push({ 'target.id': oid(q.targetId) });
  if (q.risk === 'sensitive') and.push({ action: { $in: SENSITIVE_ACTIONS } });
  if (q.risk === 'destructive') and.push({ action: { $in: DESTRUCTIVE_ACTIONS } });
  if (withCategory && CATEGORY_KEYS.includes(q.category)) and.push(categoryMatch(q.category));

  const range = {};
  if (q.from) {
    const d = istDayStart(q.from) || new Date(q.from);
    if (!Number.isNaN(d.getTime())) range.$gte = d;
  }
  if (q.to) {
    const start = istDayStart(q.to);
    const d = start ? new Date(start.getTime() + DAY_MS - 1) : new Date(q.to);
    if (!Number.isNaN(d.getTime())) range.$lte = d;
  }
  if (Object.keys(range).length) and.push({ createdAt: range });

  const text = String(q.q || '').trim().slice(0, 100);
  if (text) {
    const re = new RegExp(escapeRegex(text), 'i');
    const or = [{ actorEmail: re }, { action: re }, { ip: re }, { 'payload.reason': re }, { 'target.model': re }];
    if (isOid(text)) or.push({ 'target.id': oid(text) }, { actorAdminId: oid(text) });
    const admins = await Admin.find({ $or: [{ name: re }, { email: re }] }).select('_id').limit(50).lean();
    if (admins.length) or.push({ actorAdminId: { $in: admins.map((a) => a._id) } });
    and.push({ $or: or });
  }
  return and.length ? { $and: and } : {};
};

/* -------------------------------------------------------------------------- */
/* Target names                                                               */
/* -------------------------------------------------------------------------- */

const rupees = (paise) => {
  const r = Number(paise || 0) / 100;
  const digits = Number.isInteger(r) ? 0 : 2;
  return `₹${r.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

/** model -> (ids) -> Map(id -> { label, gone? }) with allowlisted fields only. */
const RESOLVERS = {
  User: async (ids) => {
    const rows = await User.find({ _id: { $in: ids } }).select('name phone deletedPhone status').lean();
    return new Map(rows.map((u) => {
      const deleted = u.status === 'deleted';
      const phone = deleted ? u.deletedPhone : u.phone;
      return [String(u._id), { label: u.name || phone || 'Unnamed user', note: deleted ? 'deleted account' : null }];
    }));
  },
  Listing: async (ids) => {
    const rows = await Listing.find({ _id: { $in: ids } }).select('title city').lean();
    return new Map(rows.map((l) => [String(l._id), { label: l.title || 'Untitled listing', note: l.city || null }]));
  },
  Booking: async (ids) => {
    const rows = await Booking.find({ _id: { $in: ids } }).select('listingId checkInDate').populate('listingId', 'title').lean();
    return new Map(rows.map((b) => [String(b._id), {
      label: b.listingId?.title ? `Stay at ${b.listingId.title}` : 'Booking',
      note: b.checkInDate ? `check-in ${new Date(b.checkInDate).toISOString().slice(0, 10)}` : null,
    }]));
  },
  Payment: async (ids) => {
    const rows = await Payment.find({ _id: { $in: ids } }).select('amount').lean();
    return new Map(rows.map((p) => [String(p._id), { label: `${rupees(p.amount)} payment` }]));
  },
  Payout: async (ids) => {
    const rows = await Payout.find({ _id: { $in: ids } }).select('amountPaise hostId').populate('hostId', 'name').lean();
    return new Map(rows.map((p) => [String(p._id), { label: `${rupees(p.amountPaise)} payout`, note: p.hostId?.name ? `to ${p.hostId.name}` : null }]));
  },
  Admin: async (ids) => {
    const rows = await Admin.find({ _id: { $in: ids } }).select('name email').lean();
    return new Map(rows.map((a) => [String(a._id), { label: a.name || a.email }]));
  },
  FeaturedArea: async (ids) => {
    const rows = await FeaturedArea.find({ _id: { $in: ids } }).select('name').lean();
    return new Map(rows.map((f) => [String(f._id), { label: f.name }]));
  },
  Suggestion: async (ids) => {
    const rows = await Suggestion.find({ _id: { $in: ids } }).select('place').lean();
    return new Map(rows.map((s) => [String(s._id), { label: s.place }]));
  },
};

/** A name for a target that no longer exists, from what the entry recorded. */
const labelFromPayload = (log) => {
  const p = log.payload || {};
  if (log.action === 'featured.delete' && p.name) return p.name;
  if (log.action === 'suggestion.delete' && p.place) return p.place;
  if (log.action === 'listing.delete' && p.title) return p.title;
  if (log.action === 'feedback.delete' && p.rating) return `${p.rating}★ review`;
  if ((log.action === 'admin.create' || log.action === 'admin.delete') && p.email) return p.name || p.email;
  return null;
};

const withTargets = async (logs) => {
  const byModel = new Map();
  for (const log of logs) {
    const model = log.target?.model;
    const id = log.target?.id ? String(log.target.id) : null;
    if (!model || !id || !RESOLVERS[model] || !isOid(id)) continue;
    if (!byModel.has(model)) byModel.set(model, new Set());
    byModel.get(model).add(id);
  }
  const found = new Map();
  // Admins in one lookup; a removed admin keeps their id so "everything by" still works.
  const actorIds = [...new Set(logs.map((l) => (l.actorAdminId ? String(l.actorAdminId) : null)).filter((id) => id && isOid(id)))];
  const actors = new Map((await Admin.find({ _id: { $in: actorIds.map(oid) } }).select('name email role').lean()).map((a) => [String(a._id), a]));
  await Promise.all([...byModel].map(async ([model, ids]) => {
    const map = await RESOLVERS[model]([...ids].map(oid));
    for (const [id, v] of map) found.set(`${model}:${id}`, v);
  }));

  // Removed admins: name them from their own "added" or "removed" entry.
  const goneAdmins = [...(byModel.get('Admin') || [])].filter((id) => !found.has(`Admin:${id}`));
  const removedNames = new Map();
  if (goneAdmins.length) {
    const rows = await AuditLog.find({ 'target.model': 'Admin', 'target.id': { $in: goneAdmins.map(oid) }, action: { $in: ['admin.create', 'admin.delete'] } })
      .select('target payload action').sort({ createdAt: -1 }).lean();
    for (const r of rows) {
      const name = r.payload?.name || r.payload?.email;
      if (name && !removedNames.has(String(r.target.id))) removedNames.set(String(r.target.id), name);
    }
  }

  return logs.map((log) => {
    const model = log.target?.model;
    const id = log.target?.id ? String(log.target.id) : null;
    let targetLabel = null;
    let targetNote = null;
    let targetGone = false;
    if (model === 'PlatformSettings') targetLabel = 'Platform settings';
    else if (model && id) {
      const hit = found.get(`${model}:${id}`);
      if (hit) {
        targetLabel = hit.label;
        targetNote = hit.note || null;
      } else {
        targetLabel = labelFromPayload(log) || (model === 'Admin' ? removedNames.get(id) || null : null);
        targetGone = RESOLVERS[model] !== undefined || model === 'Feedback';
      }
    }
    const actorId = log.actorAdminId ? String(log.actorAdminId) : null;
    const actor = actorId ? actors.get(actorId) : null;
    return {
      _id: log._id,
      actorAdminId: actorId
        ? actor
          ? { _id: actorId, name: actor.name, email: actor.email, role: actor.role }
          : { _id: actorId, name: null, email: log.actorEmail || null, role: null, removed: true }
        : null,
      actorEmail: log.actorEmail,
      action: log.action,
      target: log.target,
      payload: log.payload,
      ip: log.ip,
      userAgent: log.userAgent,
      createdAt: log.createdAt,
      category: categoryOf(log.action),
      risk: riskOf(log.action),
      targetLabel,
      targetNote,
      targetGone,
    };
  });
};

/* -------------------------------------------------------------------------- */
/* Handlers                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * GET /admin/audit-logs — newest first.
 * Query: page, limit, actorAdminId, action, category, risk, targetModel,
 * targetId, q, from, to (India dates, inclusive).
 */
export const listAuditLogs = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = await buildFilter(req.query);
    const [items, total] = await Promise.all([
      AuditLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      AuditLog.countDocuments(filter),
    ]);
    return res.status(200).json({ data: await withTargets(items), pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * GET /admin/audit-logs/summary
 * - cards: today, last 7 days, sensitive data opened and destructive actions
 *   in the last 7 days, admins active in the last 7 days (whole log)
 * - categories: counts with the page's filters applied except the category,
 *   so each chip's number is what the list shows when it is picked
 * - admins: everyone who has an entry, busiest first
 * - actions: every action recorded, with counts
 */
export const auditSummary = async (req, res) => {
  try {
    const today = istToday();
    const weekAgo = new Date(today.getTime() - 6 * DAY_MS);
    const filter = await buildFilter(req.query, { withCategory: false });

    const facet = Object.fromEntries(CATEGORY_KEYS.map((k) => [k, [{ $match: categoryMatch(k) }, { $count: 'n' }]]));
    facet.all = [{ $count: 'n' }];

    const [cats, cards, actors, actions] = await Promise.all([
      AuditLog.aggregate([{ $match: filter }, { $facet: facet }]),
      AuditLog.aggregate([
        { $match: { createdAt: { $gte: weekAgo } } },
        {
          $facet: {
            today: [{ $match: { createdAt: { $gte: today } } }, { $count: 'n' }],
            week: [{ $count: 'n' }],
            sensitive: [{ $match: { action: { $in: SENSITIVE_ACTIONS } } }, { $count: 'n' }],
            destructive: [{ $match: { action: { $in: DESTRUCTIVE_ACTIONS } } }, { $count: 'n' }],
            admins: [{ $group: { _id: '$actorAdminId' } }, { $count: 'n' }],
          },
        },
      ]),
      AuditLog.aggregate([
        { $group: { _id: '$actorAdminId', count: { $sum: 1 }, lastAt: { $max: '$createdAt' }, email: { $last: '$actorEmail' } } },
        { $sort: { count: -1 } },
        { $limit: 100 },
      ]),
      AuditLog.aggregate([{ $group: { _id: '$action', count: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    ]);

    const n = (arr) => arr?.[0]?.n || 0;
    const admins = await Admin.find({ _id: { $in: actors.map((a) => a._id).filter(Boolean) } }).select('name email role status').lean();
    const adminById = new Map(admins.map((a) => [String(a._id), a]));

    return res.status(200).json({
      data: {
        cards: {
          today: n(cards[0].today),
          last7Days: n(cards[0].week),
          sensitive7Days: n(cards[0].sensitive),
          destructive7Days: n(cards[0].destructive),
          activeAdmins7Days: n(cards[0].admins),
        },
        categories: Object.fromEntries(['all', ...CATEGORY_KEYS].map((k) => [k, n(cats[0][k])])),
        admins: actors.map((a) => {
          const admin = adminById.get(String(a._id));
          return {
            _id: a._id,
            name: admin?.name || null,
            email: admin?.email || a.email || null,
            role: admin?.role || null,
            removed: !admin,
            count: a.count,
            lastAt: a.lastAt,
          };
        }),
        actions: actions.map((a) => ({ action: a._id, count: a.count, category: categoryOf(a._id), risk: riskOf(a._id) })),
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};
