import { CANCELLATION_POLICIES, DEFAULT_CANCELLATION_POLICY } from '../constants/payment.js';

/**
 * Cancellation terms and refunds.
 *
 * The three policies (flexible, moderate, strict) have rules an admin edits
 * in settings (`cancellation.policies`), and deadlines count back from a
 * check-in time an admin sets (`cancellation.checkInTimeIst`, India time),
 * separate from the payout check-in time.
 *
 * A booking keeps a copy of its terms from when it was ordered
 * (`Booking.cancellationTerms`), so a later change never alters a booking
 * already made. Bookings from before that copy existed use the built-in rules
 * counted from midnight UTC of the check-in day, as they always were.
 *
 * Terms: { policy, checkInTimeIst (HH:mm, or null = midnight UTC), rules }
 * Rules: [{ hoursBefore, refundPct }], most hours first. Cancelling at least
 * `hoursBefore` hours before check-in gives `refundPct` % of the room price
 * (and the GST on it) back. Under every rule's hours, or once check-in has
 * passed, nothing is refunded.
 */

const POLICY_IDS = ['flexible', 'moderate', 'strict'];
const HOUR_MS = 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * HOUR_MS;
const DEFAULT_CHECK_IN_TIME = '12:00';

/** The built-in rules (constants/payment.js), as refund percentages. */
const builtInRules = (policy) => (CANCELLATION_POLICIES[policy] || CANCELLATION_POLICIES[DEFAULT_CANCELLATION_POLICY])
  .rules.map((r) => ({ hoursBefore: r.hoursBefore, refundPct: Math.round(r.refundFraction * 100) }));

const sortRules = (rules) => [...rules]
  .map((r) => ({ hoursBefore: Number(r.hoursBefore), refundPct: Number(r.refundPct) }))
  .sort((a, b) => b.hoursBefore - a.hoursBefore);

const policyId = (policy) => (POLICY_IDS.includes(policy) ? policy : DEFAULT_CANCELLATION_POLICY);

/**
 * The cancellation settings in force: the check-in time and each policy's
 * rules. Anything not saved yet (settings made before this existed) falls back
 * to the defaults.
 */
const currentPolicies = (settings) => {
  const c = settings?.cancellation || {};
  const policies = {};
  for (const id of POLICY_IDS) {
    const saved = c.policies?.[id];
    policies[id] = Array.isArray(saved) && saved.length ? sortRules(saved) : builtInRules(id);
  }
  return { checkInTimeIst: c.checkInTimeIst || DEFAULT_CHECK_IN_TIME, policies };
};

/** The terms a booking made now under `policy` gets (copied onto it). */
const termsFor = (policy, settings) => {
  const current = currentPolicies(settings);
  const id = policyId(policy);
  return { policy: id, checkInTimeIst: current.checkInTimeIst, rules: current.policies[id] };
};

/** A booking's own terms, or the old built-in ones for bookings made before terms were stored. */
const termsOfBooking = (booking) => {
  const t = booking?.cancellationTerms;
  if (t && Array.isArray(t.rules) && t.rules.length) {
    return { policy: policyId(t.policy), checkInTimeIst: t.checkInTimeIst || null, rules: sortRules(t.rules) };
  }
  const id = policyId(booking?.cancellationPolicy);
  return { policy: id, checkInTimeIst: null, rules: builtInRules(id) };
};

/**
 * The moment check-in counts from: the check-in day (stored as UTC midnight
 * of that calendar day) at `checkInTimeIst` India time, or UTC midnight when
 * no time is set (older bookings).
 */
const checkInAt = (checkInDate, checkInTimeIst) => {
  const d = new Date(checkInDate);
  const midnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (!checkInTimeIst) return new Date(midnightUtc);
  const [hh, mm] = String(checkInTimeIst).split(':').map(Number);
  return new Date(midnightUtc + (hh * 60 + mm) * 60 * 1000 - IST_OFFSET_MS);
};

/**
 * The deadlines for one stay, most generous first: cancelling at or before
 * `until` refunds `refundPct` %. After the last one (and after check-in)
 * nothing is refunded. A rule whose deadline has the same refund as the one
 * before it is merged into it.
 */
const deadlines = (terms, checkInDate) => {
  const start = checkInAt(checkInDate, terms.checkInTimeIst);
  const out = [];
  for (const r of sortRules(terms.rules)) {
    if (r.refundPct <= 0) continue;
    const until = new Date(start.getTime() - r.hoursBefore * HOUR_MS);
    // Rules run from most hours (most refund) down; a later rule with the
    // same % just extends the window.
    const prev = out[out.length - 1];
    if (prev && prev.refundPct === r.refundPct) prev.until = until;
    else out.push({ until, refundPct: r.refundPct, hoursBefore: r.hoursBefore });
  }
  return { checkInAt: start, deadlines: out };
};

/** Which rule applies to a cancellation at `at`: { refundPct, hoursBefore } (0 / null when none). */
const ruleAt = (terms, checkInDate, at) => {
  const start = checkInAt(checkInDate, terms.checkInTimeIst);
  const hoursLeft = (start.getTime() - at.getTime()) / HOUR_MS;
  if (hoursLeft < 0) return { refundPct: 0, hoursBefore: null, hoursLeft, checkInAt: start };
  for (const r of sortRules(terms.rules)) {
    if (hoursLeft >= r.hoursBefore) return { refundPct: r.refundPct, hoursBefore: r.hoursBefore, hoursLeft, checkInAt: start };
  }
  return { refundPct: 0, hoursBefore: null, hoursLeft, checkInAt: start };
};

/**
 * The refund for cancelling at `cancelledAt` (default now), in paise.
 * The room price and its GST are refunded at the same %; there is no guest
 * service fee. Pass `terms` (a booking's own: termsOfBooking), or a `policy`
 * name for the built-in rules counted from midnight UTC.
 */
const computeRefund = ({
  terms,
  policy,
  checkInDate,
  cancelledAt,
  subtotalPaise = 0,
  taxPaise = 0,
  serviceFeePaise = 0, // eslint-disable-line no-unused-vars
}) => {
  const t = terms || { policy: policyId(policy), checkInTimeIst: null, rules: builtInRules(policyId(policy)) };
  const now = cancelledAt ? new Date(cancelledAt) : new Date();
  const rule = ruleAt(t, checkInDate, now);
  const refundFraction = rule.refundPct / 100;

  const subtotalRefundPaise = Math.floor(subtotalPaise * refundFraction);
  const taxRefundPaise = Math.floor(taxPaise * refundFraction);
  return {
    refundFraction,
    refundPct: rule.refundPct,
    subtotalRefundPaise,
    taxRefundPaise,
    serviceFeeRefundPaise: 0,
    totalRefundPaise: subtotalRefundPaise + taxRefundPaise,
    policy: t.policy,
    ruleAppliedHoursBefore: rule.hoursBefore,
    hoursBeforeCheckIn: Math.round(Math.max(0, rule.hoursLeft) * 10) / 10,
    checkInAt: rule.checkInAt,
  };
};

/**
 * Check rules sent by an admin for one policy. Returns them sorted (most
 * hours first) or throws with a message the admin can act on.
 */
const MAX_RULES = 6;
const MAX_HOURS = 24 * 365;
const validateRules = (rules, label) => {
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > MAX_RULES) {
    throw new Error(`${label}: give between 1 and ${MAX_RULES} rules`);
  }
  for (const r of rules) {
    if (!Number.isInteger(r?.hoursBefore) || r.hoursBefore < 0 || r.hoursBefore > MAX_HOURS) {
      throw new Error(`${label}: hours before check-in must be a whole number from 0 to ${MAX_HOURS}`);
    }
    if (!Number.isInteger(r?.refundPct) || r.refundPct < 0 || r.refundPct > 100) {
      throw new Error(`${label}: the refund must be a whole percentage from 0 to 100`);
    }
  }
  const sorted = sortRules(rules);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].hoursBefore === sorted[i - 1].hoursBefore) throw new Error(`${label}: two rules have the same deadline`);
    if (sorted[i].refundPct > sorted[i - 1].refundPct) {
      throw new Error(`${label}: the refund can't go up nearer check-in`);
    }
  }
  return sorted;
};

export default {
  POLICY_IDS,
  DEFAULT_CHECK_IN_TIME,
  builtInRules,
  currentPolicies,
  termsFor,
  termsOfBooking,
  checkInAt,
  deadlines,
  computeRefund,
  validateRules,
};
