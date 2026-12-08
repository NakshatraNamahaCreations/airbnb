import mongoose from 'mongoose';

import PlatformSettings from '../models/platformSettings.model.js';
import hostPlanOptions from './hostPlanOptions.js';
import { ValidationError } from '../utils/error.js';
import fieldCrypto from '../utils/fieldCrypto.js';
import refundPolicy from './refundPolicy.service.js';

const KEY = 'platform';
const CACHE_MS = 30 * 1000;

let cached = null;
let cachedAt = 0;

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const TAN_RE = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Current settings as a plain object. Creates the document with defaults the
 * first time. Cached briefly so request handlers can call this freely.
 */
const get = async ({ fresh = false } = {}) => {
  if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
  const doc = await PlatformSettings.findOneAndUpdate(
    { key: KEY },
    { $setOnInsert: { key: KEY } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  cached = doc.toObject();
  cachedAt = Date.now();
  return cached;
};

const clearCache = () => { cached = null; cachedAt = 0; };

/* -------------------------------------------------------------------------- */
/* validation                                                                 */
/* -------------------------------------------------------------------------- */

const fail = (message) => { throw new ValidationError('INVALID_SETTINGS', message); };

const num = (v, label, { min, max, integer = false }) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${label} must be a number`);
  if (integer && !Number.isInteger(v)) fail(`${label} must be a whole number`);
  if (min !== undefined && v < min) fail(`${label} must be at least ${min}`);
  if (max !== undefined && v > max) fail(`${label} must be at most ${max}`);
  return v;
};
const bool = (v, label) => { if (typeof v !== 'boolean') fail(`${label} must be true or false`); return v; };
const str = (v, label, max = 300) => {
  if (typeof v !== 'string') fail(`${label} must be text`);
  if (v.length > max) fail(`${label} is too long`);
  return v.trim();
};

/**
 * Check the full list of host plans sent by the admin (it replaces the saved
 * list). A plan with an `id` must be one that exists now and keeps that id;
 * a plan without one is new and gets a fresh id.
 */
const validatePlans = (plans, current) => {
  if (!Array.isArray(plans)) fail('Plans must be a list');
  if (plans.length === 0) fail('Add at least one plan');
  if (plans.length > hostPlanOptions.MAX_PLANS) fail(`Add at most ${hostPlanOptions.MAX_PLANS} plans`);

  const existing = new Set(hostPlanOptions.planOptions(current).map((p) => p.id));
  const seenIds = new Set();
  const seenNames = new Set();

  const out = plans.map((p, i) => {
    if (!p || typeof p !== 'object') fail('Each plan must be an object');
    const label = `Plan ${i + 1}`;

    let id;
    if (p.id !== undefined && p.id !== null && p.id !== '') {
      id = String(p.id);
      if (!existing.has(id)) fail(`${label} has an unknown id`);
      if (seenIds.has(id)) fail(`${label} is listed twice`);
    } else {
      id = new mongoose.Types.ObjectId().toString();
    }
    seenIds.add(id);

    const name = str(p.name, `${label} name`, 60);
    if (!name) fail(`${label} needs a name`);
    const key = name.toLowerCase();
    if (seenNames.has(key)) fail(`Two plans are called “${name}”: give each plan its own name`);
    seenNames.add(key);

    const description = p.description === undefined || p.description === null ? '' : str(p.description, `${label} description`, 160);
    if (!['month', 'year'].includes(p.durationUnit)) fail(`${label} length must be in months or years`);

    return {
      id,
      name,
      description,
      pricePaise: num(p.pricePaise, `${label} price`, { min: 100, max: 10000000, integer: true }),
      durationCount: num(p.durationCount, `${label} length`, { min: 1, max: 120, integer: true }),
      durationUnit: p.durationUnit,
      onSale: p.onSale === undefined ? true : bool(p.onSale, `${label} on sale`),
      recommended: p.recommended === undefined ? false : bool(p.recommended, `${label} recommended`),
    };
  });

  if (out.filter((p) => p.recommended).length > 1) fail('Only one plan can be marked as recommended');
  if (out.some((p) => p.recommended && !p.onSale)) fail('The recommended plan must be on sale');
  return out;
};

/**
 * Check a partial update and return only the recognised fields, flattened to
 * dotted paths for $set. Unknown fields are ignored; bad values are rejected.
 */
const validatePatch = (patch = {}, current) => {
  const set = {};
  const { hostPlan, commission, tax, payout, business, cancellation } = patch;

  if (cancellation) {
    if (cancellation.checkInTimeIst !== undefined) {
      const t = str(cancellation.checkInTimeIst, 'Refund check-in time', 5);
      if (!TIME_RE.test(t)) fail('Refund check-in time must be HH:mm');
      set['cancellation.checkInTimeIst'] = t;
    }
    if (cancellation.policies !== undefined) {
      const policies = cancellation.policies;
      if (!policies || typeof policies !== 'object' || Array.isArray(policies)) fail('Cancellation policies must be an object');
      for (const key of Object.keys(policies)) {
        if (!refundPolicy.POLICY_IDS.includes(key)) fail(`Unknown cancellation policy: ${key}`);
        try {
          set[`cancellation.policies.${key}`] = refundPolicy.validateRules(policies[key], `${key[0].toUpperCase()}${key.slice(1)} policy`);
        } catch (err) {
          fail(err.message);
        }
      }
    }
  }

  if (hostPlan) {
    if (hostPlan.plans !== undefined) {
      set['hostPlan.plans'] = validatePlans(hostPlan.plans, current);
    }
    if (hostPlan.required !== undefined) {
      const required = bool(hostPlan.required, 'Plan required');
      // Requiring the plan also requires hosts' PAN and bank details, which are
      // stored encrypted: the server must have its encryption key first.
      if (required && !fieldCrypto.isConfigured()) {
        fail('Set FIELD_ENCRYPTION_KEY on the server before requiring the host plan');
      }
      set['hostPlan.required'] = required;
    }
    if (hostPlan.renewWindowDays !== undefined) {
      set['hostPlan.renewWindowDays'] = num(hostPlan.renewWindowDays, 'Renewal window', { min: 0, max: 365, integer: true });
    }

    // While the plan is required, hosts must have something to buy.
    const required = set['hostPlan.required'] ?? !!current?.hostPlan?.required;
    const plans = set['hostPlan.plans'] ?? hostPlanOptions.planOptions(current);
    if (required && !plans.some((p) => p.onSale)) {
      fail('Keep at least one plan on sale while hosts must have a plan');
    }
  }

  if (commission) {
    const minPct = commission.minPct !== undefined
      ? num(commission.minPct, 'Minimum commission', { min: 0, max: 100 }) : current.commission.minPct;
    const maxPct = commission.maxPct !== undefined
      ? num(commission.maxPct, 'Maximum commission', { min: 0, max: 100 }) : current.commission.maxPct;
    if (minPct > maxPct) fail('Minimum commission cannot be above the maximum');
    const defaultPct = commission.defaultPct !== undefined
      ? num(commission.defaultPct, 'Default commission', { min: 0, max: 100 }) : current.commission.defaultPct;
    if (defaultPct < minPct || defaultPct > maxPct) {
      fail(`Default commission must be between ${minPct}% and ${maxPct}%`);
    }
    if (commission.minPct !== undefined) set['commission.minPct'] = minPct;
    if (commission.maxPct !== undefined) set['commission.maxPct'] = maxPct;
    if (commission.defaultPct !== undefined) set['commission.defaultPct'] = defaultPct;
  }

  if (business) {
    if (business.legalName !== undefined) set['business.legalName'] = str(business.legalName, 'Legal name', 200);
    if (business.address !== undefined) set['business.address'] = str(business.address, 'Address', 500);
    if (business.gstin !== undefined) {
      const gstin = str(business.gstin, 'GSTIN', 15).toUpperCase();
      if (gstin && !GSTIN_RE.test(gstin)) fail('GSTIN is not in a valid format');
      set['business.gstin'] = gstin;
      if (gstin) set['business.stateCode'] = gstin.slice(0, 2);
    }
    if (business.stateCode !== undefined && set['business.stateCode'] === undefined) {
      const code = str(business.stateCode, 'State code', 2);
      if (code && !/^[0-9]{2}$/.test(code)) fail('State code must be the 2-digit GST state code');
      set['business.stateCode'] = code;
    }
    if (business.pan !== undefined) {
      const pan = str(business.pan, 'PAN', 10).toUpperCase();
      if (pan && !PAN_RE.test(pan)) fail('PAN is not in a valid format');
      set['business.pan'] = pan;
    }
    for (const [field, label] of [['sacStay', 'SAC for stays'], ['sacCommission', 'SAC for commission'], ['sacHostPlan', 'SAC for the host plan']]) {
      if (business[field] !== undefined) {
        const code = str(business[field], label, 8);
        if (!/^[0-9]{6}$/.test(code)) fail(`${label} must be a 6-digit SAC code`);
        set[`business.${field}`] = code;
      }
    }
    if (business.tan !== undefined) {
      const tan = str(business.tan, 'TAN', 10).toUpperCase();
      if (tan && !TAN_RE.test(tan)) fail('TAN is not in a valid format');
      set['business.tan'] = tan;
    }
  }

  if (tax) {
    for (const [field, label] of [
      ['subscriptionGstPct', 'GST on the host plan'],
      ['commissionGstPct', 'GST on commission'],
      ['tdsPct', 'TDS rate'],
      ['tcsPct', 'TCS rate'],
    ]) {
      if (tax[field] !== undefined) set[`tax.${field}`] = num(tax[field], label, { min: 0, max: 100 });
    }
    if (tax.stayGstSlabs !== undefined) {
      const slabs = tax.stayGstSlabs;
      if (!Array.isArray(slabs) || slabs.length === 0 || slabs.length > 6) fail('Stay GST needs between 1 and 6 slabs');
      let previous = 0;
      slabs.forEach((slab, i) => {
        const last = i === slabs.length - 1;
        num(slab.ratePct, 'Stay GST rate', { min: 0, max: 100 });
        if (last) {
          if (slab.uptoNightlyPaise !== null && slab.uptoNightlyPaise !== undefined) fail('The last stay GST slab must have no upper limit');
        } else {
          num(slab.uptoNightlyPaise, 'Stay GST slab limit', { min: 1, integer: true });
          if (slab.uptoNightlyPaise <= previous) fail('Stay GST slab limits must increase');
          previous = slab.uptoNightlyPaise;
        }
      });
      set['tax.stayGstSlabs'] = slabs.map((s, i) => ({
        uptoNightlyPaise: i === slabs.length - 1 ? null : s.uptoNightlyPaise,
        ratePct: s.ratePct,
      }));
    }
    if (tax.enabled !== undefined) {
      const enabled = bool(tax.enabled, 'Tax enabled');
      // Charging GST without a registration is unlawful, so require it first.
      const gstin = set['business.gstin'] !== undefined ? set['business.gstin'] : current.business.gstin;
      if (enabled && !gstin) fail('Enter the company GSTIN before switching tax on');
      set['tax.enabled'] = enabled;
    }
  }

  if (payout) {
    if (payout.delayHoursAfterCheckIn !== undefined) {
      set['payout.delayHoursAfterCheckIn'] = num(payout.delayHoursAfterCheckIn, 'Payout delay', { min: 0, max: 720, integer: true });
    }
    if (payout.checkInTimeIst !== undefined) {
      const t = str(payout.checkInTimeIst, 'Check-in time', 5);
      if (!TIME_RE.test(t)) fail('Check-in time must be HH:mm');
      set['payout.checkInTimeIst'] = t;
    }
  }

  return set;
};

/** Apply a partial update. Returns { before, after, changed } for the audit log. */
const update = async (patch, adminId) => {
  const before = await get({ fresh: true });
  const set = validatePatch(patch, before);
  if (Object.keys(set).length === 0) return { before, after: before, changed: {} };

  const doc = await PlatformSettings.findOneAndUpdate(
    { key: KEY },
    { $set: { ...set, updatedByAdminId: adminId } },
    { new: true },
  );
  clearCache();
  return { before, after: doc.toObject(), changed: set };
};

export default { get, update, clearCache, validatePatch, GSTIN_RE, PAN_RE };
