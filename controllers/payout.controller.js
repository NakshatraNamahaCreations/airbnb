/**
 * Host earnings and payouts: the admin's endpoints and the host's own view.
 */
import mongoose from 'mongoose';

import Booking from '../models/booking.model.js';
import Listing from '../models/listing.model.js';
import HostEarning from '../models/hostEarning.model.js';
import Payout from '../models/payout.model.js';
import User from '../models/user.model.js';
import earnings from '../services/earnings.service.js';
import fieldCrypto from '../utils/fieldCrypto.js';
import { writeAudit, writeAuditOrFail } from '../utils/auditLogger.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';
import { serverError } from '../utils/serverError.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

const sendError = (res, err) => {
  if (err?.statusCode) return res.status(err.statusCode).json({ code: err.code, message: err.message });
  return serverError(null, res, err);
};

/* -------------------------------------------------------------------------- */
/* admin                                                                   */
/* -------------------------------------------------------------------------- */

const DAY = 24 * 60 * 60 * 1000;
const HOST_FIELDS = 'name phone email deletedPhone status profileImage hostProfile.payoutDetails.holderName hostProfile.payoutDetails.accountLast4 hostProfile.payoutDetails.ifsc hostProfile.payoutDetails.bankName hostProfile.payoutDetails.verified';

/**
 * Lines that can go in a payout right now: the same rule createPayout claims
 * with, so "due now" always equals the payout an admin then creates.
 */
const dueRule = (now) => ({ status: 'open', payableFrom: { $lte: now } });
const upcomingRule = (now) => ({ status: 'open', payableFrom: { $gt: now } });

/** Per host: the sum, line count and first and last dates of the lines matching `match`. */
const byHost = (match) => HostEarning.aggregate([
  { $match: match },
  { $group: { _id: '$hostId', sum: { $sum: '$amountPaise' }, lines: { $sum: 1 }, first: { $min: '$payableFrom' }, last: { $max: '$payableFrom' } } },
  { $sort: { sum: -1 } },
  { $limit: 500 },
]);

const hostInfo = (h, id) => {
  const bank = h?.hostProfile?.payoutDetails;
  return {
    hostId: id,
    name: h?.name || '',
    phone: h?.deletedPhone || h?.phone || '',
    email: h && h.status !== 'deleted' ? h.email || null : null,
    profileImage: h?.profileImage || null,
    // active | suspended | deleted | missing (no such account any more)
    account: !h ? 'missing' : h.status === 'deleted' ? 'deleted' : h.status === 'suspended' ? 'suspended' : 'active',
    bank: bank?.accountLast4
      ? { holderName: bank.holderName, accountMasked: `XXXXXX${bank.accountLast4}`, ifsc: bank.ifsc, bankName: bank.bankName || null, verified: !!bank.verified }
      : null,
  };
};

const hostsById = async (ids) => {
  const hosts = await User.find({ _id: { $in: ids } }).select(HOST_FIELDS).lean();
  return new Map(hosts.map((h) => [String(h._id), h]));
};

/** GET /admin/payouts/due — hosts with money due now, largest first. */
const listDue = async (req, res) => {
  try {
    const rows = await byHost(dueRule(new Date()));
    const byId = await hostsById(rows.map((r) => r._id));
    return res.status(200).json({
      data: rows.map((r) => {
        const info = hostInfo(byId.get(String(r._id)), r._id);
        return {
          ...info,
          duePaise: r.sum,
          lineCount: r.lines,
          dueSince: r.first,
          canPay: r.sum > 0 && !!info.bank?.verified,
        };
      }),
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/** GET /admin/payouts/upcoming — hosts with earnings that become due later, soonest first. */
const listUpcoming = async (req, res) => {
  try {
    const rows = await byHost(upcomingRule(new Date()));
    rows.sort((a, b) => a.first - b.first);
    const byId = await hostsById(rows.map((r) => r._id));
    return res.status(200).json({
      data: rows.map((r) => ({
        ...hostInfo(byId.get(String(r._id)), r._id),
        upcomingPaise: r.sum,
        lineCount: r.lines,
        nextDueOn: r.first,
        lastDueOn: r.last,
      })),
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/**
 * Hosts with money due now: ready (a verified bank account), blocked (not
 * verified) or owing back (refunds outweigh earnings). Same rule as the
 * list's Create payout button (createPayout pays deleted or suspended hosts
 * too: they are still owed).
 */
const splitDue = (due, byId) => {
  let ready = 0; let readyPaise = 0; let blocked = 0; let owing = 0;
  for (const r of due) {
    if (r.sum <= 0) { owing += 1; continue; }
    const info = hostInfo(byId.get(String(r._id)), r._id);
    if (info.bank?.verified) { ready += 1; readyPaise += r.sum; } else blocked += 1;
  }
  return { ready, readyPaise, blocked, owing };
};

/** For the admin bell: hosts ready to be paid now, and payouts waiting for their transfer. */
const payoutCounts = async (now = new Date()) => {
  const [due, pending] = await Promise.all([byHost(dueRule(now)), Payout.countDocuments({ status: 'pending' })]);
  const byId = await hostsById(due.map((r) => r._id));
  return { ready: splitDue(due, byId).ready, pending };
};

/**
 * GET /admin/payouts/summary — for the page header and tab counts:
 * due now (ready or blocked), coming up, waiting for a bank transfer, and paid.
 */
const payoutsSummary = async (req, res) => {
  try {
    const now = new Date();
    const since30 = new Date(now.getTime() - 30 * DAY);
    const [due, upcoming, payoutRows, pending] = await Promise.all([
      byHost(dueRule(now)),
      byHost(upcomingRule(now)),
      Payout.aggregate([{ $facet: {
        byStatus: [{ $group: { _id: '$status', n: { $sum: 1 }, sum: { $sum: '$amountPaise' } } }],
        paid30: [{ $match: { status: 'paid', paidAt: { $gte: since30 } } }, { $group: { _id: null, n: { $sum: 1 }, sum: { $sum: '$amountPaise' } } }],
      } }]),
      Payout.find({ status: 'pending' }).select('hostId bank.accountLast4 createdAt').lean(),
    ]);
    const byId = await hostsById([...due.map((r) => r._id), ...pending.map((p) => p.hostId)]);

    const { ready, readyPaise, blocked, owing } = splitDue(due, byId);
    const status = Object.fromEntries((payoutRows[0]?.byStatus || []).map((s) => [s._id, s]));
    const nextUpcoming = upcoming.reduce((m, r) => (!m || r.first < m ? r.first : m), null);
    // The export pays into the account the payout was made for; a changed account is skipped.
    const bankChanged = pending.filter((p) => byId.get(String(p.hostId))?.hostProfile?.payoutDetails?.accountLast4 !== p.bank?.accountLast4).length;

    return res.status(200).json({
      data: {
        due: {
          hosts: due.filter((r) => r.sum > 0).length,
          totalPaise: due.reduce((s, r) => s + Math.max(0, r.sum), 0),
          ready,
          readyPaise,
          blocked,
          // Refunds outweigh earnings: these hosts owe money back for now.
          owing,
        },
        upcoming: {
          hosts: upcoming.length,
          totalPaise: upcoming.reduce((s, r) => s + r.sum, 0),
          nextDueOn: nextUpcoming,
        },
        pending: {
          count: status.pending?.n || 0,
          totalPaise: status.pending?.sum || 0,
          oldestCreatedAt: pending.reduce((m, p) => (!m || p.createdAt < m ? p.createdAt : m), null),
          bankChanged,
        },
        paid: {
          count: status.paid?.n || 0,
          totalPaise: status.paid?.sum || 0,
          last30Days: { count: payoutRows[0]?.paid30[0]?.n || 0, totalPaise: payoutRows[0]?.paid30[0]?.sum || 0 },
        },
        cancelled: { count: status.cancelled?.n || 0 },
      },
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/** POST /admin/payouts { hostId, note } — pay a host everything due now. */
const createPayout = async (req, res) => {
  try {
    const { hostId, note } = req.body || {};
    if (!isOid(hostId)) return res.status(400).json({ message: 'invalid hostId' });
    const payout = await earnings.createPayout({ hostId, adminId: req.adminId, note });
    await writeAudit(req, {
      action: 'payout.create',
      target: { model: 'Payout', id: String(payout._id) },
      payload: { hostId, amountPaise: payout.amountPaise, lineCount: payout.lineCount },
    });
    return res.status(201).json({ message: 'payout created', data: payout });
  } catch (err) {
    return sendError(res, err);
  }
};

/**
 * GET /admin/payouts?status=&hostId=&q=
 *   q  host name/phone/email, bank reference (UTR) or payout id
 * Each row also says how long a pending one has waited, whether the host's
 * bank account changed since (the export skips those), and who created or paid it.
 */
const listPayouts = async (req, res) => {
  try {
    const { page, limit, skip, sort, q } = parsePagination(req.query, { sort: '-createdAt' });
    const filter = {};
    if (['pending', 'paid', 'cancelled'].includes(req.query.status)) filter.status = req.query.status;
    if (req.query.hostId && isOid(req.query.hostId)) filter.hostId = req.query.hostId;
    if (q) {
      const rx = { $regex: escapeRegex(q), $options: 'i' };
      const people = await User.find({ $or: [{ name: rx }, { phone: rx }, { email: rx }, { deletedPhone: rx }] }).select('_id').limit(500).lean();
      filter.$or = [{ hostId: { $in: people.map((p) => p._id) } }, { reference: rx }];
      if (/^[0-9a-f]{24}$/i.test(q)) filter.$or.push({ _id: new mongoose.Types.ObjectId(q) });
    }
    const [items, total] = await Promise.all([
      Payout.find(filter)
        .populate('hostId', 'name phone email deletedPhone status profileImage hostProfile.payoutDetails.accountLast4')
        .populate('createdByAdminId', 'name email')
        .populate('paidByAdminId', 'name email')
        .sort(sort).skip(skip).limit(limit).lean(),
      Payout.countDocuments(filter),
    ]);
    const now = Date.now();
    const data = items.map((p) => {
      const h = p.hostId && typeof p.hostId === 'object' ? p.hostId : null;
      const currentLast4 = h?.hostProfile?.payoutDetails?.accountLast4;
      return {
        ...p,
        hostId: h ? {
          _id: h._id,
          name: h.name,
          phone: h.deletedPhone || h.phone,
          email: h.status === 'deleted' ? undefined : h.email,
          profileImage: h.profileImage || null,
          account: h.status === 'deleted' ? 'deleted' : h.status === 'suspended' ? 'suspended' : 'active',
        } : p.hostId,
        waitingDays: p.status === 'pending' ? Math.floor((now - new Date(p.createdAt).getTime()) / DAY) : null,
        bankChanged: p.status === 'pending' && !!h && currentLast4 !== p.bank?.accountLast4,
      };
    });
    return res.status(200).json({ data, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return sendError(res, err);
  }
};

/** GET /admin/payouts/:id — the payout and the bookings it covers. */
const getPayout = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const payout = await Payout.findById(id)
      .populate('hostId', 'name phone email')
      .populate('createdByAdminId', 'name email')
      .populate('paidByAdminId', 'name email')
      .lean();
    if (!payout) return res.status(404).json({ message: 'payout not found' });
    const lines = await HostEarning.find({ payoutId: id })
      .populate('bookingId', 'checkInDate checkOutDate status amountPaise')
      .populate('listingId', 'title')
      .sort({ payableFrom: 1 })
      .lean();
    return res.status(200).json({ data: { payout, lines } });
  } catch (err) {
    return sendError(res, err);
  }
};

/** POST /admin/payouts/:id/mark-paid { reference, paidAt? } */
const markPaid = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const paidAt = req.body?.paidAt ? new Date(req.body.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt > new Date()) {
      return res.status(422).json({ message: 'paidAt must be a date that is not in the future' });
    }
    const payout = await earnings.markPaid({ payoutId: id, adminId: req.adminId, reference: req.body?.reference, paidAt });
    await writeAudit(req, {
      action: 'payout.mark_paid',
      target: { model: 'Payout', id },
      payload: { reference: payout.reference, amountPaise: payout.amountPaise, paidAt },
    });
    return res.status(200).json({ message: 'payout marked paid', data: payout });
  } catch (err) {
    return sendError(res, err);
  }
};

/** POST /admin/payouts/:id/cancel { reason } */
const cancelPayout = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(422).json({ message: 'reason is required' });
    const payout = await earnings.cancelPayout({ payoutId: id, adminId: req.adminId, reason });
    await writeAudit(req, { action: 'payout.cancel', target: { model: 'Payout', id }, payload: { reason } });
    return res.status(200).json({ message: 'payout cancelled', data: payout });
  } catch (err) {
    return sendError(res, err);
  }
};

const csvCell = (v) => {
  const s = String(v ?? '');
  // Neutralise spreadsheet formulas, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

/**
 * GET /admin/payouts/export.csv — pending payouts with full bank details, for
 * a bulk bank transfer upload. super_admin only; every export is audited.
 */
const exportPending = async (req, res) => {
  try {
    const payouts = await Payout.find({ status: 'pending' }).sort({ createdAt: 1 }).lean();
    const hosts = await User.find({ _id: { $in: payouts.map((p) => p.hostId) } })
      .select('+hostProfile.payoutDetails.accountNumberEnc hostProfile.payoutDetails.holderName hostProfile.payoutDetails.ifsc hostProfile.payoutDetails.accountLast4 name phone')
      .lean();
    const byId = new Map(hosts.map((h) => [String(h._id), h]));

    const header = ['payout_id', 'host_name', 'phone', 'beneficiary_name', 'account_number', 'ifsc', 'amount_inr', 'created_at'];
    const rows = [header.map(csvCell).join(',')];
    let skipped = 0;
    for (const p of payouts) {
      const h = byId.get(String(p.hostId));
      const bank = h?.hostProfile?.payoutDetails;
      // Only pay into the account the payout was created for.
      if (!bank?.accountNumberEnc || bank.accountLast4 !== p.bank?.accountLast4) { skipped += 1; continue; }
      rows.push([
        String(p._id),
        h.name || '',
        h.phone || '',
        bank.holderName,
        fieldCrypto.decrypt(bank.accountNumberEnc),
        bank.ifsc,
        (p.amountPaise / 100).toFixed(2),
        new Date(p.createdAt).toISOString(),
      ].map(csvCell).join(','));
    }

    await writeAuditOrFail(req, {
      action: 'payout.export',
      target: { model: 'Payout' },
      payload: { count: rows.length - 1, skipped },
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="pending-payouts-${new Date().toISOString().slice(0, 10)}.csv"`);
    if (skipped) res.setHeader('X-Skipped-Payouts', String(skipped));
    return res.status(200).send(`${rows.join('\r\n')}\r\n`);
  } catch (err) {
    return sendError(res, err);
  }
};

/** GET /admin/users/:id/earnings — a host's balances and recent lines. */
const adminHostEarnings = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const [summary, lines] = await Promise.all([
      earnings.summaryFor(id),
      HostEarning.find({ hostId: id }).populate('listingId', 'title').sort({ payableFrom: -1 }).limit(100).lean(),
    ]);
    return res.status(200).json({ data: { summary, lines } });
  } catch (err) {
    return sendError(res, err);
  }
};

/* -------------------------------------------------------------------------- */
/* host                                                                       */
/* -------------------------------------------------------------------------- */

/** What a host sees about a booking at one of their listings. */
const hostViewOfBooking = (b) => {
  const p = b.pricing;
  const s = p?.settlement;
  return {
    _id: b._id,
    listing: b.listingId ? { _id: b.listingId._id, title: b.listingId.title } : null,
    checkInDate: b.checkInDate,
    checkOutDate: b.checkOutDate,
    guests: b.guests,
    guestName: (b.guestId?.name || '').split(' ')[0] || null,
    status: b.status,
    message: b.message || null,
    money: p
      ? {
        nights: p.nights,
        nightlyPricePaise: p.nightlyPricePaise,
        subtotalPaise: p.subtotalPaise,
        guestPaidPaise: p.guestTotalPaise,
        stayGstToYouPaise: (s || p).stayGstToHostPaise,
        commissionPct: p.commissionPct,
        commissionPaise: (s || p).commissionPaise,
        commissionGstPaise: (s || p).commissionGstPaise,
        tdsPaise: (s || p).tdsPaise,
        tcsPaise: (s || p).tcsPaise,
        youEarnPaise: (s || p).hostPayoutPaise,
        afterCancellation: !!s,
      }
      : null,
  };
};

/** GET /hosts/me/bookings?scope=upcoming|past */
const myHostBookings = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const listingIds = (await Listing.find({ hostId: req.userId }).select('_id').lean()).map((l) => l._id);
    const startOfToday = new Date();
    startOfToday.setUTCHours(0, 0, 0, 0);

    const filter = {
      $or: [{ hostId: req.userId }, { listingId: { $in: listingIds } }],
      status: { $in: ['confirmed', 'accepted', 'completed', 'cancelled', 'cancelled_by_admin', 'no_show'] },
      // Only stays that were confirmed: not payments refunded because the
      // dates had already gone to someone else.
      confirmedAt: { $exists: true },
    };
    const past = req.query.scope === 'past';
    filter.checkOutDate = past ? { $lt: startOfToday } : { $gte: startOfToday };

    const [items, total] = await Promise.all([
      Booking.find(filter)
        .populate('listingId', 'title')
        .populate('guestId', 'name')
        .sort({ checkInDate: past ? -1 : 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Booking.countDocuments(filter),
    ]);
    return res.status(200).json({ data: items.map(hostViewOfBooking), pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return sendError(res, err);
  }
};

/** GET /hosts/me/earnings — balances, recent lines and payouts. */
const myEarnings = async (req, res) => {
  try {
    const [summary, lines, payouts] = await Promise.all([
      earnings.summaryFor(req.userId),
      HostEarning.find({ hostId: req.userId, status: { $ne: 'void' } })
        .populate('listingId', 'title')
        .populate('bookingId', 'checkInDate checkOutDate status')
        .sort({ payableFrom: -1 })
        .limit(50)
        .lean(),
      Payout.find({ hostId: req.userId, status: { $ne: 'cancelled' } })
        .select('amountPaise status reference paidAt createdAt bank.accountLast4 lineCount')
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
    ]);
    const now = new Date();
    return res.status(200).json({
      data: {
        summary,
        lines: lines.map((l) => ({
          _id: l._id,
          kind: l.kind,
          amountPaise: l.amountPaise,
          status: l.status === 'open' ? (l.payableFrom <= now ? 'due' : 'upcoming') : l.status,
          payableFrom: l.payableFrom,
          listing: l.listingId ? { _id: l.listingId._id, title: l.listingId.title } : null,
          booking: l.bookingId
            ? { _id: l.bookingId._id, checkInDate: l.bookingId.checkInDate, checkOutDate: l.bookingId.checkOutDate, status: l.bookingId.status }
            : null,
          note: l.note || null,
        })),
        payouts,
      },
    });
  } catch (err) {
    return sendError(res, err);
  }
};

export {
  listDue,
  listUpcoming,
  payoutsSummary,
  createPayout,
  listPayouts,
  getPayout,
  markPaid,
  cancelPayout,
  exportPending,
  adminHostEarnings,
  myHostBookings,
  myEarnings,
  payoutCounts,
};
