/**
 * The host plan: what a host buys to list properties.
 *
 * The admin can offer several plans (services/hostPlanOptions.js). They differ
 * only by price and length; all of them give the same hosting access. Every
 * purchase is a subscription row with `plan: 'host_plan'`, the chosen plan's
 * id in `planOptionId`, and its name, price, length and GST copied onto it, so
 * later settings changes only affect new purchases and renewals.
 *
 * A host's access runs until the latest `activeUntil` among their active rows.
 * That date is copied onto the user and every listing they own
 * (`hostSubActiveUntil`), which is what listing queries filter on.
 */
import dayjs from 'dayjs';

import Subscription from '../models/subscription.model.js';
import Payment from '../models/payment.model.js';
import User from '../models/user.model.js';
import Listing from '../models/listing.model.js';
import invoiceNumber from './invoiceNumber.service.js';
import hostPlanOptions from './hostPlanOptions.js';
import { apiLogger } from '../utils/logger.js';

const HOST_PLAN_ID = 'host_plan';
const LEGACY_PREMIUM_ID = 'premium_monthly';

/** A captured payment can activate an intent from any of these states. */
const ACTIVATABLE = ['pending_payment', 'failed', 'expired'];

/**
 * What one plan costs right now. All money in paise. `option` defaults to the
 * plan picked when none is named. `id` is always 'host_plan' (the kind of
 * subscription); `planId` says which plan.
 */
const quote = (settings, option = hostPlanOptions.defaultOption(settings) || hostPlanOptions.planOptions(settings)[0]) => {
  const { tax } = settings;
  const basePaise = option.pricePaise;
  const gstRatePct = tax.enabled ? tax.subscriptionGstPct : 0;
  const gstPaise = Math.round((basePaise * gstRatePct) / 100);
  const amountPaise = basePaise + gstPaise;
  const months = hostPlanOptions.monthsOf(option);
  return {
    id: HOST_PLAN_ID,
    planId: option.id,
    name: option.name,
    description: option.description || '',
    recommended: !!option.recommended,
    onSale: option.onSale !== false,
    basePaise,
    gstRatePct,
    gstPaise,
    amountPaise,
    currency: 'INR',
    durationCount: option.durationCount,
    durationUnit: option.durationUnit,
    months,
    // The total spread over the plan's months, for comparing plans.
    perMonthPaise: Math.round(amountPaise / months),
    taxEnabled: !!tax.enabled,
  };
};

/** Quotes for the plans on sale (or every plan, for the admin), in display order. */
const quotes = (settings, { includeOffSale = false } = {}) => {
  const list = includeOffSale ? hostPlanOptions.planOptions(settings) : hostPlanOptions.onSaleOptions(settings);
  return list.map((o) => quote(settings, o));
};

const addDuration = (from, count, unit) => dayjs(from).add(count, unit).toDate();

/** When the host's access ends, or null when they have none. */
const accessUntil = async (userId, now = new Date()) => {
  const latest = await Subscription.findOne({
    userId,
    plan: HOST_PLAN_ID,
    status: 'active',
    activeUntil: { $gt: now },
  }).sort({ activeUntil: -1 }).lean();
  return latest?.activeUntil || null;
};

/** Copy the host's access end date onto the user and all their listings. */
const syncHostAccess = async (userId) => {
  const until = await accessUntil(userId);
  if (until) {
    await User.updateOne({ _id: userId }, { $set: { 'hostProfile.subscriptionActiveUntil': until } });
    // timestamps: false, so a plan change doesn't reset how long a listing has waited for review.
    await Listing.updateMany({ hostId: userId }, { $set: { hostSubActiveUntil: until } }, { timestamps: false });
  } else {
    await User.updateOne({ _id: userId }, { $unset: { 'hostProfile.subscriptionActiveUntil': 1 } });
    await Listing.updateMany({ hostId: userId }, { $unset: { hostSubActiveUntil: 1 } }, { timestamps: false });
  }
  return until;
};

/** The period that ends last (the one `accessUntil` reports). */
const latestRow = (userId, now = new Date()) => Subscription.findOne({
  userId, plan: HOST_PLAN_ID, status: 'active', activeUntil: { $gt: now },
}).sort({ activeUntil: -1 }).lean();

/** Plan id and name of a period; none for free time given by an admin. */
const planOf = (row) => (row && row.source !== 'admin_grant'
  ? { planId: row.planOptionId || null, planName: row.planName || null }
  : { planId: null, planName: null });

/**
 * Status shown to the host. `canRenew` opens once the plan is within the
 * renewal window (or has ended); renewing early extends from the current end.
 * `planId` / `planName` describe the period that ends at `activeUntil`.
 */
const statusFor = async (userId, settings, now = new Date()) => {
  const until = await accessUntil(userId, now);
  const windowMs = (settings.hostPlan.renewWindowDays || 0) * 24 * 60 * 60 * 1000;

  if (until) {
    const renewFrom = new Date(until.getTime() - windowMs);
    return {
      status: 'active',
      plan: HOST_PLAN_ID,
      ...planOf(await latestRow(userId, now)),
      activeUntil: until,
      canRenew: now >= renewFrom,
      renewFrom,
    };
  }

  const last = await Subscription.findOne({
    userId, plan: HOST_PLAN_ID, activeUntil: { $lte: now },
  }).sort({ activeUntil: -1 }).lean();

  return {
    status: last ? 'expired' : 'none',
    plan: last ? HOST_PLAN_ID : null,
    ...planOf(last),
    activeUntil: last?.activeUntil || null,
    canRenew: true,
    renewFrom: null,
  };
};

/**
 * Activate a paid intent. The caller must have checked that the payment
 * belongs to this intent's order and that its amount equals `amountPaise`.
 *
 * @param {{ subscriptionId: *, razorpayOrderId: string, razorpayPaymentId: string, razorpaySignature?: string }} p
 * @returns {Promise<{ outcome: 'activated'|'already_active'|'not_activatable', subscription: object }>}
 */
const activatePaid = async ({ subscriptionId, razorpayOrderId, razorpayPaymentId, razorpaySignature }) => {
  const sub = await Subscription.findById(subscriptionId);
  if (!sub) return { outcome: 'not_activatable', subscription: null };
  if (sub.status === 'active') return { outcome: 'already_active', subscription: sub };
  if (!ACTIVATABLE.includes(sub.status)) return { outcome: 'not_activatable', subscription: sub };

  const now = new Date();
  const currentEnd = await accessUntil(sub.userId, now);
  const start = currentEnd && currentEnd > now ? currentEnd : now;
  const activeUntil = addDuration(start, sub.durationCount || 1, sub.durationUnit || 'year');

  const set = {
    status: 'active',
    razorpayPaymentId,
    activeFrom: start,
    activeUntil,
    lastPaymentAt: now,
  };
  if (razorpaySignature) set.razorpaySignature = razorpaySignature;

  // Claim: the app's /verify and the webhook can arrive together.
  const activated = await Subscription.findOneAndUpdate(
    { _id: sub._id, status: { $in: ACTIVATABLE } },
    { $set: set, $unset: { expiresAt: 1 } },
    { new: true },
  );
  if (!activated) {
    const current = await Subscription.findById(sub._id);
    return { outcome: current?.status === 'active' ? 'already_active' : 'not_activatable', subscription: current };
  }

  const paymentSet = {
    userId: activated.userId,
    amount: activated.amountPaise,
    currency: activated.currency,
    status: 'captured',
    provider: 'razorpay',
    razorpayOrderId,
    razorpayPaymentId,
    meta: { kind: 'subscription', plan: activated.plan, subscriptionId: String(activated._id) },
  };
  if (razorpaySignature) paymentSet.razorpaySignature = razorpaySignature;
  await Payment.findOneAndUpdate(
    { razorpayPaymentId },
    { $set: paymentSet, $setOnInsert: { capturedAt: now } },
    { upsert: true, new: true },
  );

  // A tax invoice is due only when GST was charged.
  if ((activated.gstPaise || 0) > 0 && !activated.invoiceNumber) {
    try {
      const number = await invoiceNumber.next('SUB', now);
      await Subscription.updateOne({ _id: activated._id }, { $set: { invoiceNumber: number } });
      activated.invoiceNumber = number;
    } catch (err) {
      apiLogger.error('host plan invoice number not assigned', { subscriptionId: String(activated._id), err: err.message });
    }
  }

  await syncHostAccess(activated.userId);
  return { outcome: 'activated', subscription: activated };
};

/**
 * Give a host free access for a number of days, added after any access they
 * already have. Always a new row: paid rows are never edited.
 */
const grant = async ({ userId, adminId, durationDays, reason }) => {
  const now = new Date();
  const currentEnd = await accessUntil(userId, now);
  const start = currentEnd && currentEnd > now ? currentEnd : now;
  const row = await Subscription.create({
    userId,
    plan: HOST_PLAN_ID,
    planName: 'Admin grant',
    status: 'active',
    amountPaise: 0,
    basePaise: 0,
    gstPaise: 0,
    gstRatePct: 0,
    currency: 'INR',
    source: 'admin_grant',
    grantedByAdminId: adminId,
    grantReason: reason || '',
    activeFrom: start,
    activeUntil: addDuration(start, durationDays, 'day'),
  });
  const until = await syncHostAccess(userId);
  return { subscription: row, activeUntil: until };
};

/** End all of a host's current access now (their listings stop being shown). */
const revoke = async ({ userId }) => {
  const now = new Date();
  const result = await Subscription.updateMany(
    { userId, plan: HOST_PLAN_ID, status: 'active', activeUntil: { $gt: now } },
    { $set: { status: 'cancelled', activeUntil: now } },
  );
  await syncHostAccess(userId);
  return { revoked: result.modifiedCount || 0 };
};

/**
 * A host-plan payment was refunded (`totalRefundedPaise` in all so far).
 *
 *   full refund     the period it paid for is cancelled: access ends now if it
 *                   is the current period, and any renewal queued after it moves
 *                   earlier by the time removed, so no paid day is lost
 *   partial refund  a goodwill gesture: the plan stays as it is
 *
 * Either way, when the payment had a GST invoice, the newly refunded part gets
 * a numbered credit note. Safe to call again with the same total.
 */
const applyRefund = async ({ subscriptionId, totalRefundedPaise, at = new Date() }) => {
  const sub = await Subscription.findById(subscriptionId);
  if (!sub) return null;

  const total = Math.min(Math.max(0, totalRefundedPaise), sub.amountPaise);
  const newly = total - (sub.refundedPaise || 0);
  if (newly <= 0) return { subscription: sub, cancelled: false };

  const set = { refundedPaise: total };

  if (sub.invoiceNumber && (sub.gstPaise || 0) > 0 && sub.amountPaise > 0) {
    const taxable = Math.round((newly * (sub.basePaise || 0)) / sub.amountPaise);
    try {
      set.creditNotes = [...(sub.creditNotes || []), {
        number: await invoiceNumber.next('CRN', at),
        refundPaise: newly,
        taxablePaise: taxable,
        gstPaise: newly - taxable,
        issuedAt: at,
      }];
    } catch (err) {
      apiLogger.error('host plan credit note number not assigned', { subscriptionId: String(sub._id), err: err.message });
    }
  }

  const fullyRefunded = total >= sub.amountPaise;
  let cancelled = false;
  if (fullyRefunded && sub.status === 'active' && sub.activeUntil && sub.activeUntil > at) {
    const from = sub.activeFrom && sub.activeFrom > at ? sub.activeFrom : at;
    const removedMs = sub.activeUntil.getTime() - from.getTime();
    set.status = 'cancelled';
    set.activeUntil = from;
    cancelled = true;

    // Pull later (queued) periods forward by the time removed.
    const later = await Subscription.find({
      userId: sub.userId,
      plan: HOST_PLAN_ID,
      status: 'active',
      _id: { $ne: sub._id },
      activeFrom: { $gte: sub.activeUntil },
    });
    for (const row of later) {
      await Subscription.updateOne({ _id: row._id }, {
        $set: {
          activeFrom: new Date(row.activeFrom.getTime() - removedMs),
          activeUntil: new Date(row.activeUntil.getTime() - removedMs),
        },
      });
    }
  }

  await Subscription.updateOne({ _id: sub._id }, { $set: set });
  await syncHostAccess(sub.userId);
  return { subscription: await Subscription.findById(sub._id), cancelled };
};

export default {
  HOST_PLAN_ID,
  LEGACY_PREMIUM_ID,
  ACTIVATABLE,
  quote,
  quotes,
  addDuration,
  accessUntil,
  syncHostAccess,
  statusFor,
  activatePaid,
  grant,
  revoke,
  applyRefund,
};
