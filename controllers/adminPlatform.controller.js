/**
 * Admin endpoints for platform settings and the host plan.
 */
import mongoose from 'mongoose';

import User from '../models/user.model.js';
import Subscription from '../models/subscription.model.js';
import settingsService from '../services/settings.service.js';
import hostPlan from '../services/hostPlan.service.js';
import hostPlanOptions from '../services/hostPlanOptions.js';
import refundPolicy from '../services/refundPolicy.service.js';
import { writeAudit } from '../utils/auditLogger.js';
import { serverError } from '../utils/serverError.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

const sendError = (res, err) => {
  if (err?.statusCode) return res.status(err.statusCode).json({ code: err.code, message: err.message });
  return serverError(null, res, err);
};

/* -------------------------------------------------------------------------- */
/* SETTINGS                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every host plan (on sale or not) with what it costs now and how many hosts
 * hold it today. The settings' own `plans` list is replaced by the full list,
 * so settings saved before plans became a list show their single plan too.
 */
const withPlans = async (settings) => {
  const now = new Date();
  const counts = await Subscription.aggregate([
    { $match: { plan: hostPlan.HOST_PLAN_ID, status: 'active', activeUntil: { $gt: now }, planOptionId: { $exists: true } } },
    { $group: { _id: '$planOptionId', hosts: { $addToSet: '$userId' } } },
    { $project: { n: { $size: '$hosts' } } },
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.n]));
  // Hosts with a plan running right now, each once: on one they bought, or
  // only on time an admin gave them.
  const [holders] = await Subscription.aggregate([
    { $match: {
      plan: hostPlan.HOST_PLAN_ID,
      status: 'active',
      activeUntil: { $gt: now },
      $or: [{ activeFrom: { $lte: now } }, { activeFrom: { $exists: false } }],
    } },
    { $group: { _id: '$userId', bought: { $max: { $cond: [{ $eq: ['$source', 'admin_grant'] }, 0, 1] } } } },
    { $group: { _id: null, total: { $sum: 1 }, bought: { $sum: '$bought' } } },
  ]);
  const plans = hostPlanOptions.planOptions(settings);
  return {
    hostsOnPlan: {
      total: holders?.total || 0,
      bought: holders?.bought || 0,
      givenOnly: (holders?.total || 0) - (holders?.bought || 0),
    },
    // Cancellation rules in force (built-in ones until an admin saves their own).
    settings: { ...settings, hostPlan: { ...settings.hostPlan, plans }, cancellation: refundPolicy.currentPolicies(settings) },
    hostPlanQuote: hostPlan.quote(settings),
    hostPlanQuotes: hostPlan.quotes(settings, { includeOffSale: true })
      .map((q) => ({ ...q, activeHosts: byId.get(q.planId) || 0 })),
  };
};

/** GET /admin/settings — current settings plus what each host plan costs now. */
const getSettings = async (req, res) => {
  try {
    const settings = await settingsService.get({ fresh: true });
    return res.status(200).json({ data: await withPlans(settings) });
  } catch (err) {
    return sendError(res, err);
  }
};

/** PATCH /admin/settings — partial update (super_admin). Every change is audited. */
const updateSettings = async (req, res) => {
  try {
    const { before, after, changed } = await settingsService.update(req.body || {}, req.adminId);

    if (Object.keys(changed).length > 0) {
      const previous = {};
      for (const path of Object.keys(changed)) {
        previous[path] = path.split('.').reduce((o, k) => (o == null ? o : o[k]), before);
      }
      await writeAudit(req, {
        action: 'settings.update',
        target: { model: 'PlatformSettings', id: String(after._id) },
        payload: { changed, previous },
      });
    }

    return res.status(200).json({
      message: 'settings updated',
      data: await withPlans(after),
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/* -------------------------------------------------------------------------- */
/* HOST PLAN PER USER                                                         */
/* -------------------------------------------------------------------------- */

const describe = (row) => ({
  _id: row._id,
  status: row.status,
  plan: row.plan,
  planName: row.planName || null,
  durationCount: row.durationCount ?? null,
  durationUnit: row.durationUnit || null,
  activeFrom: row.activeFrom || null,
  activeUntil: row.activeUntil || null,
  source: row.source || 'razorpay',
  grantedByAdmin: row.grantedByAdminId || null,
  grantReason: row.grantReason || null,
  lastPaymentAt: row.lastPaymentAt || null,
  amountPaise: row.amountPaise,
  basePaise: row.basePaise ?? null,
  gstPaise: row.gstPaise ?? null,
  currency: row.currency,
  invoiceNumber: row.invoiceNumber || null,
  refundedPaise: row.refundedPaise || 0,
  creditNotes: (row.creditNotes || []).map((n) => ({ number: n.number, issuedAt: n.issuedAt, refundPaise: n.refundPaise })),
  createdAt: row.createdAt,
});

/** GET /admin/users/:id/subscription — the user's host plan status and history. */
const getUserSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const user = await User.findById(id).select('_id name email phone roles').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const settings = await settingsService.get();
    const status = await hostPlan.statusFor(id, settings);

    const rows = await Subscription.find({
      userId: id,
      status: { $in: ['active', 'expired', 'cancelled'] },
      activeUntil: { $exists: true },
    })
      .sort({ activeUntil: -1 })
      .limit(50)
      .populate('grantedByAdminId', 'email name role')
      .lean();

    const current = rows.find((r) => r.plan === hostPlan.HOST_PLAN_ID && r.status === 'active'
      && r.activeUntil > new Date());

    return res.status(200).json({
      data: {
        user,
        subscription: current
          ? { ...describe(current), status: 'active', activeUntil: status.activeUntil }
          : { status: status.status, plan: status.plan, activeUntil: status.activeUntil },
        history: rows.map(describe),
        required: !!settings.hostPlan.required,
      },
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/** POST /admin/users/:id/grant-premium — give free host-plan time. */
const grantHostPlan = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const user = await User.findById(id).select('_id status').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });
    if (user.status === 'deleted') return res.status(400).json({ message: 'user is deleted' });

    const durationDays = Number.parseInt(req.body?.durationDays, 10);
    if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 3650) {
      return res.status(422).json({ message: 'durationDays must be 1..3650' });
    }
    const reason = String(req.body?.reason || '').trim();

    const before = await hostPlan.accessUntil(id);
    const { subscription, activeUntil } = await hostPlan.grant({
      userId: id,
      adminId: req.adminId,
      durationDays,
      reason,
    });
    const extended = !!before;

    await writeAudit(req, {
      action: 'subscription.grant',
      target: { model: 'User', id },
      payload: {
        plan: hostPlan.HOST_PLAN_ID,
        durationDays,
        extended,
        activeUntil,
        subscriptionId: String(subscription._id),
        reason,
      },
    });

    return res.status(200).json({
      message: extended ? 'host plan extended' : 'host plan granted',
      data: {
        userId: id,
        subscriptionId: String(subscription._id),
        plan: subscription.plan,
        status: subscription.status,
        activeUntil,
        extended,
        source: subscription.source,
      },
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/** POST /admin/users/:id/revoke-host-plan — end the user's host plan now. */
const revokeHostPlan = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(422).json({ message: 'reason is required' });

    const user = await User.findById(id).select('_id').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const { revoked } = await hostPlan.revoke({ userId: id });

    await writeAudit(req, {
      action: 'subscription.revoke',
      target: { model: 'User', id },
      payload: { plan: hostPlan.HOST_PLAN_ID, revoked, reason },
    });

    return res.status(200).json({ message: 'host plan revoked', data: { userId: id, revoked } });
  } catch (err) {
    return sendError(res, err);
  }
};

export { getSettings, updateSettings, getUserSubscription, grantHostPlan, revokeHostPlan };
