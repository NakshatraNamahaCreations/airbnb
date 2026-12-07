import mongoose from 'mongoose';
import asyncHandler from '../middlewares/asyncHandler.js';
import { apiLogger } from '../utils/logger.js';
import { ValidationError, NotFoundError } from '../utils/error.js';

import Subscription from '../models/subscription.model.js';
import User from '../models/user.model.js';

import razorpayService from '../services/razorpay.service.js';
import settingsService from '../services/settings.service.js';
import hostPlan from '../services/hostPlan.service.js';
import hostPlanOptions from '../services/hostPlanOptions.js';
import hostTaxProfile from '../services/hostTaxProfile.service.js';
import { verifyCheckoutSignature } from '../utils/signature.js';
import { getKeySecret } from '../config/razorpay.js';
import { BOOKING_PAYMENT_TTL_MIN } from '../constants/payment.js';

/* -------------------------------------------------------------------------- */
/* GET /subscriptions/plan                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The host plans on sale right now (price, GST, length), in display order.
 * `plan` is the one picked when none is named, for older app versions.
 */
const getPlan = asyncHandler(async (req, res) => {
  const settings = await settingsService.get();
  const fallback = hostPlanOptions.defaultOption(settings);
  return res.status(200).json({
    plans: hostPlan.quotes(settings),
    plan: fallback ? hostPlan.quote(settings, fallback) : null,
    required: !!settings.hostPlan.required,
  });
});

/* -------------------------------------------------------------------------- */
/* POST /subscriptions/order                                                  */
/* -------------------------------------------------------------------------- */

const createSubscriptionOrder = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { plan: kind = hostPlan.HOST_PLAN_ID, planId } = req.body || {};

  // Only host plans are sold. (The old guest Premium plan is retired.)
  if (kind !== hostPlan.HOST_PLAN_ID) {
    throw new ValidationError('UNKNOWN_PLAN', `Unknown plan: ${kind}`);
  }

  // Don't take money from someone who can't yet host.
  const user = await User.findById(userId).select('aadhaar face hostProfile.tax hostProfile.payoutDetails').lean();
  if (!user) throw new NotFoundError('User not found');
  if (!(user.aadhaar === true && user.face === true)) {
    throw new ValidationError('kyc_required', 'Complete Aadhaar and face verification before subscribing');
  }

  const settings = await settingsService.get();
  // The plan is non-refundable, so take payment only from someone who can
  // then actually host: tax and payout details (with the host terms) first.
  if (settings.hostPlan.required) {
    const missing = hostTaxProfile.missing(user.hostProfile);
    if (missing.length > 0) {
      return res.status(403).json({
        code: 'tax_profile_required',
        message: 'Add your tax and payout details before subscribing.',
        missing,
      });
    }
  }
  const status = await hostPlan.statusFor(userId, settings);
  if (status.status === 'active' && !status.canRenew) {
    return res.status(400).json({
      code: 'ALREADY_ACTIVE',
      message: 'You already have an active subscription',
      data: { plan: status.plan, activeUntil: status.activeUntil, renewFrom: status.renewFrom },
    });
  }

  // The chosen plan must be on sale now. App versions that name no plan get
  // the default one.
  const option = planId === undefined || planId === null || planId === ''
    ? hostPlanOptions.defaultOption(settings)
    : hostPlanOptions.findOnSale(settings, planId);
  if (!option) {
    throw new ValidationError('UNKNOWN_PLAN', 'This plan is not available any more. Pick another plan.');
  }
  const plan = hostPlan.quote(settings, option);

  // Reuse an order that is still open for the same plan at the same price and
  // length, so tapping Pay twice can't create two payments for one purchase.
  let intent = await Subscription.findOne({
    userId,
    plan: plan.id,
    planOptionId: plan.planId,
    durationCount: plan.durationCount,
    durationUnit: plan.durationUnit,
    status: 'pending_payment',
    amountPaise: plan.amountPaise,
    expiresAt: { $gt: new Date() },
    razorpayOrderId: { $exists: true },
  }).sort({ createdAt: -1 });

  if (!intent) {
    intent = await Subscription.create({
      userId,
      plan: plan.id,
      planOptionId: plan.planId,
      planName: plan.name,
      amountPaise: plan.amountPaise,
      basePaise: plan.basePaise,
      gstPaise: plan.gstPaise,
      gstRatePct: plan.gstRatePct,
      durationCount: plan.durationCount,
      durationUnit: plan.durationUnit,
      billingStateCode: user.hostProfile?.tax?.stateCode,
      currency: plan.currency,
      status: 'pending_payment',
      expiresAt: new Date(Date.now() + BOOKING_PAYMENT_TTL_MIN * 60 * 1000),
    });

    let order;
    try {
      order = await razorpayService.createOrder({
        amountPaise: plan.amountPaise,
        receipt: String(intent._id),
        notes: { intentId: String(intent._id), userId: String(userId), plan: plan.id, planId: plan.planId },
        currency: plan.currency,
      });
    } catch (err) {
      await Subscription.deleteOne({ _id: intent._id });
      apiLogger.error('razorpay.createOrder (subscription) failed', { err: err.message });
      throw new ValidationError('PAYMENT_GATEWAY', 'Could not create payment order');
    }

    intent.razorpayOrderId = order.id;
    await intent.save();
  }

  return res.status(201).json({
    intentId: String(intent._id),
    orderId: intent.razorpayOrderId,
    amount: intent.amountPaise,
    currency: intent.currency,
    plan: intent.plan,
    planId: intent.planOptionId,
    planName: intent.planName,
    breakdown: {
      basePaise: intent.basePaise,
      gstPaise: intent.gstPaise,
      gstRatePct: intent.gstRatePct,
      amountPaise: intent.amountPaise,
    },
    expiresAt: intent.expiresAt,
  });
});

/* -------------------------------------------------------------------------- */
/* POST /subscriptions/verify                                                 */
/* -------------------------------------------------------------------------- */

const verifySubscriptionPayment = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { intentId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};

  if (!intentId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    throw new ValidationError('VALIDATION', 'intentId, razorpayOrderId, razorpayPaymentId, razorpaySignature are required');
  }
  if (!mongoose.Types.ObjectId.isValid(intentId)) {
    throw new ValidationError('VALIDATION', 'invalid intentId');
  }

  const sub = await Subscription.findById(intentId);
  if (!sub) throw new NotFoundError('Subscription intent not found');
  if (String(sub.userId) !== String(userId)) {
    throw new ValidationError('FORBIDDEN', 'Not your subscription');
  }
  if (sub.razorpayOrderId !== razorpayOrderId) {
    throw new ValidationError('ORDER_BOOKING_MISMATCH', 'Order does not belong to this intent');
  }

  // Idempotency
  if (sub.status === 'active' && sub.razorpayPaymentId === razorpayPaymentId) {
    return res.status(200).json({
      status: 'active',
      plan: sub.plan,
      planName: sub.planName || null,
      activeUntil: await hostPlan.accessUntil(userId),
      lastPaymentId: sub.razorpayPaymentId,
      idempotent: true,
    });
  }
  // A captured payment still activates an intent whose window closed or whose
  // first attempt failed: the host has paid.
  if (!hostPlan.ACTIVATABLE.includes(sub.status)) {
    throw new ValidationError('INTENT_NOT_PENDING', `Intent is in state ${sub.status}`);
  }

  // Signature
  const sigOk = verifyCheckoutSignature({
    orderId: razorpayOrderId,
    paymentId: razorpayPaymentId,
    signature: razorpaySignature,
    secret: getKeySecret(),
  });
  if (!sigOk) throw new ValidationError('SIGNATURE_MISMATCH', 'Payment signature verification failed');

  // Cross-check
  let payment;
  try {
    payment = await razorpayService.fetchPayment(razorpayPaymentId);
  } catch (err) {
    apiLogger.error('razorpay.fetchPayment (subscription) failed', { err: err.message });
    throw new ValidationError('PAYMENT_GATEWAY', 'Could not verify payment');
  }
  if (payment.order_id !== razorpayOrderId) {
    throw new ValidationError('ORDER_BOOKING_MISMATCH', 'Payment order does not match');
  }
  if (payment.status !== 'captured') {
    throw new ValidationError('PAYMENT_NOT_CAPTURED', `Payment status is ${payment.status}`);
  }
  if (Number(payment.amount) !== Number(sub.amountPaise)) {
    throw new ValidationError('AMOUNT_MISMATCH', 'Payment amount does not match plan price');
  }

  const result = await hostPlan.activatePaid({
    subscriptionId: sub._id,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
  });
  if (result.outcome === 'not_activatable') {
    throw new ValidationError('INTENT_NOT_PENDING', `Intent is in state ${result.subscription?.status}`);
  }

  return res.status(200).json({
    status: 'active',
    plan: result.subscription.plan,
    planName: result.subscription.planName || null,
    activeUntil: await hostPlan.accessUntil(userId),
    lastPaymentId: razorpayPaymentId,
    ...(result.outcome === 'already_active' ? { idempotent: true } : {}),
  });
});

/* -------------------------------------------------------------------------- */
/* GET /subscriptions/me                                                      */
/* -------------------------------------------------------------------------- */

const getMySubscription = asyncHandler(async (req, res) => {
  const { userId } = req;
  const settings = await settingsService.get();
  const status = await hostPlan.statusFor(userId, settings);

  // Guests who bought the retired Premium plan keep it until it runs out.
  const legacy = await Subscription.findOne({
    userId,
    plan: hostPlan.LEGACY_PREMIUM_ID,
    status: 'active',
    activeUntil: { $gt: new Date() },
  }).sort({ activeUntil: -1 }).lean();

  // Tax invoices for the host's plan payments (only while tax is on).
  const invoices = await Subscription.find({ userId, plan: hostPlan.HOST_PLAN_ID, invoiceNumber: { $exists: true } })
    .select('invoiceNumber lastPaymentAt amountPaise refundedPaise creditNotes')
    .sort({ lastPaymentAt: -1 })
    .limit(10)
    .lean();

  return res.status(200).json({
    status: status.status,
    plan: status.plan,
    planId: status.planId,
    planName: status.planName,
    activeUntil: status.activeUntil,
    canRenew: status.canRenew,
    invoices: invoices.map((s) => ({
      id: s._id,
      number: s.invoiceNumber,
      paidAt: s.lastPaymentAt,
      amountPaise: s.amountPaise,
      refundedPaise: s.refundedPaise || 0,
      creditNotes: (s.creditNotes || []).map((n) => ({ number: n.number, issuedAt: n.issuedAt, refundPaise: n.refundPaise })),
    })),
    renewFrom: status.renewFrom,
    required: !!settings.hostPlan.required,
    legacyPremiumUntil: legacy?.activeUntil || null,
  });
});

export {
  getPlan,
  createSubscriptionOrder,
  verifySubscriptionPayment,
  getMySubscription,
};
