/**
 * Admin KYC review: one structured view of a user's identity checks, a
 * step-by-step override that changes the flags hosting actually depends on,
 * and audited access to the Aadhaar documents.
 */
import mongoose from 'mongoose';

import User from '../models/user.model.js';
import AuditLog from '../models/auditLog.model.js';
import { findAadhaarOwner } from '../services/aadhaarGuard.service.js';
import kycReview from '../services/kycReview.service.js';
import hostTaxProfile from '../services/hostTaxProfile.service.js';
import { writeAudit, writeAuditOrFail } from '../utils/auditLogger.js';
import { KYC_RULES, kycStateOf, faceFailedByAdminOf } from './userAdmin.controller.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

const KYC_FIELDS = [
  'name', 'email', 'phone', 'dateOfBirth', 'roles', 'status', 'createdAt', 'suspensionReason',
  'aadhaar', 'face', 'faceUrl', 'faceMatchPercent', 'faceTxnId', 'faceStartedAt',
  'meonKyc', 'hostProfile.tax.panLast4', 'hostProfile.tax.nameOnPan', 'hostProfile.tax.updatedAt',
  'hostProfile.subscriptionActiveUntil', 'hostProfile.payoutDetails.accountLast4',
  'hostProfile.payoutDetails.verified',
].join(' ');

/** GET /admin/kyc/:id — everything a reviewer needs on one page. */
const getKycReview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const user = await User.findById(id).select(KYC_FIELDS).lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const meon = user.meonKyc || {};
    const aadhaar = meon.aadhaar || {};
    const pan = meon.pan || {};
    const tax = user.hostProfile?.tax;

    const duplicate = aadhaar.name ? await findAadhaarOwner(aadhaar, user._id) : null;
    const duplicateOf = duplicate
      ? { _id: duplicate._id, name: duplicate.name || null, phone: duplicate.phone || null, status: duplicate.status || null }
      : null;

    const checks = kycReview.runChecks({ user, aadhaar, pan, duplicateOf, taxProfile: tax });
    const aadhaarDob = kycReview.parseDob(aadhaar.dob);

    const audits = await AuditLog.find({ 'target.model': 'User', 'target.id': user._id, action: /^(kyc\.|user\.(suspend|activate|upgrade_to_host|downgrade_from_host))/ })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();

    const history = [
      { at: user.createdAt, type: 'account', label: 'Account created (phone verified by OTP)' },
      meon.lastInitiatedAt && { at: meon.lastInitiatedAt, type: 'aadhaar', label: 'Aadhaar verification started (DigiLocker)' },
      meon.completedAt && { at: meon.completedAt, type: 'aadhaar', label: meon.status === 'failed' ? 'Aadhaar verification failed' : 'Aadhaar verified' },
      user.faceStartedAt && { at: user.faceStartedAt, type: 'face', label: 'Face verification started' },
      tax?.updatedAt && { at: tax.updatedAt, type: 'tax', label: 'Tax & payout details saved' },
      ...audits.map((a) => ({
        at: a.createdAt,
        type: 'admin',
        label: a.action === 'kyc.override'
          ? `Override: ${a.payload?.step ? `${a.payload.step} ` : ''}marked ${a.payload?.status}`
          : a.action === 'kyc.view_documents' ? 'Aadhaar documents opened'
            : a.action.replace(/^user\./, '').replace(/_/g, ' '),
        by: a.actorEmail || null,
        reason: a.payload?.reason || null,
      })),
    ].filter(Boolean).sort((a, b) => new Date(b.at) - new Date(a.at));

    return res.status(200).json({
      data: {
        user: {
          _id: user._id,
          name: user.name || null,
          email: user.email || null,
          phone: user.phone || null,
          dateOfBirth: user.dateOfBirth || null,
          roles: user.roles || [],
          status: user.status || 'active',
          suspensionReason: user.suspensionReason || null,
          createdAt: user.createdAt || null,
        },
        verdict: kycReview.verdict({ user, meonStatus: meon.status, checks }),
        steps: {
          aadhaar: {
            verified: user.aadhaar === true,
            status: meon.status || 'not_started',
            startedAt: meon.lastInitiatedAt || null,
            completedAt: meon.completedAt || null,
            failureReason: meon.failureReason || null,
          },
          face: {
            verified: user.face === true,
            attempted: !!(user.faceUrl || user.faceStartedAt),
            matchPercent: typeof user.faceMatchPercent === 'number' ? user.faceMatchPercent : null,
            startedAt: user.faceStartedAt || null,
            transactionId: user.faceTxnId || null,
          },
          tax: {
            complete: hostTaxProfile.isComplete(user.hostProfile),
            saved: !!tax?.panLast4,
            bankVerified: !!user.hostProfile?.payoutDetails?.verified,
          },
          hostPlan: { activeUntil: user.hostProfile?.subscriptionActiveUntil || null },
        },
        aadhaar: aadhaar.name || aadhaar.maskedAadhaar
          ? {
            name: aadhaar.name || null,
            fatherName: aadhaar.fatherName || null,
            dob: aadhaarDob,
            age: kycReview.ageOn(aadhaarDob),
            gender: aadhaar.gender || null,
            maskedAadhaar: aadhaar.maskedAadhaar || null,
            address: aadhaar.address || aadhaar.aadharAddress
              || [aadhaar.house, aadhaar.locality, aadhaar.dist, aadhaar.state, aadhaar.pincode].filter(Boolean).join(', ') || null,
            state: aadhaar.state || null,
            pincode: aadhaar.pincode || null,
            photoUrl: aadhaar.aadharImage || aadhaar.aadharImg || null,
            hasDocument: !!(aadhaar.aadharFile || aadhaar.aadharXml),
            fetchedAt: aadhaar.dateTime || null,
          }
          : null,
        pan: pan.panNumber
          ? { panMasked: kycReview.maskPan(pan.panNumber), nameOnPan: pan.nameOnPan || null, hasImage: !!pan.panImage }
          : null,
        face: {
          captureUrl: user.faceUrl || null,
          matchPercent: typeof user.faceMatchPercent === 'number' ? user.faceMatchPercent : null,
          verified: user.face === true,
        },
        checks,
        duplicateOf,
        history,
        providerResponse: meon.lastResponse || null,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * POST /admin/kyc/:id/override { step: 'aadhaar'|'face', status: 'verified'|'failed', reason }
 * Sets the flag that hosting checks (user.aadhaar / user.face), not just a label.
 */
const overrideKycStep = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { step, status } = req.body || {};
    const reason = String(req.body?.reason || '').trim();
    if (!['aadhaar', 'face'].includes(step)) return res.status(422).json({ message: 'step must be aadhaar or face' });
    if (!['verified', 'failed'].includes(status)) return res.status(422).json({ message: 'status must be verified or failed' });
    if (reason.length < 3) return res.status(422).json({ message: 'reason is required' });

    const user = await User.findById(id).select('aadhaar face meonKyc.status').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const ok = status === 'verified';
    if (step === 'face' && ok && user.aadhaar !== true) {
      return res.status(422).json({ message: 'Verify Aadhaar first: face verification is checked against the Aadhaar photo' });
    }

    const set = step === 'aadhaar'
      ? { aadhaar: ok, 'meonKyc.status': ok ? 'verified' : 'failed', 'meonKyc.completedAt': new Date() }
      : { face: ok };
    set[`kycOverrides.${step}`] = { status, at: new Date() };
    // Failing Aadhaar also withdraws face verification, which depends on it.
    if (step === 'aadhaar' && !ok) set.face = false;

    await User.updateOne({ _id: id }, { $set: set });
    await writeAudit(req, {
      action: 'kyc.override',
      target: { model: 'User', id },
      payload: { step, status, reason, before: { aadhaar: !!user.aadhaar, face: !!user.face, meonStatus: user.meonKyc?.status || null } },
    });

    return res.status(200).json({ message: 'kyc updated', data: { step, status } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * POST /admin/kyc/:id/documents { reason } — links to the Aadhaar PDF / XML
 * and PAN image from DigiLocker. Needs a reason; every access is audited first.
 */
const revealKycDocuments = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) return res.status(422).json({ message: 'reason is required' });

    const user = await User.findById(id).select('meonKyc.aadhaar.aadharFile meonKyc.aadhaar.aadharXml meonKyc.pan.panImage').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    await writeAuditOrFail(req, { action: 'kyc.view_documents', target: { model: 'User', id }, payload: { reason } });

    const a = user.meonKyc?.aadhaar || {};
    return res.status(200).json({
      data: {
        aadhaarPdf: a.aadharFile || null,
        aadhaarXml: a.aadharXml || null,
        panImage: user.meonKyc?.pan?.panImage || null,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export { getKycReview, overrideKycStep, revealKycDocuments };

/* -------------------------------------------------------------------------- */
/* Queue: list and summary                                                    */
/* -------------------------------------------------------------------------- */

/*
 * The same KYC rules as the Users page (controllers/userAdmin.controller.js):
 * judged on the `aadhaar` and `face` flags hosting checks, so the two pages
 * always agree. The per-person checks (name match, age, duplicate Aadhaar)
 * need the private Aadhaar data, so they stay on the review page.
 */
const DAY = 24 * 60 * 60 * 1000;
const STALLED_DAYS = 3;
const NOT_DELETED = { status: { $ne: 'deleted' } };
const NOT_VERIFIED = { $nor: [{ aadhaar: true, face: true }] };

const queueRules = () => ({
  all: NOT_DELETED,
  review: { $and: [NOT_DELETED, KYC_RULES.failed] },
  in_progress: { $and: [NOT_DELETED, KYC_RULES.in_progress] },
  verified: { $and: [NOT_DELETED, KYC_RULES.verified] },
  not_started: { $and: [NOT_DELETED, KYC_RULES.not_started] },
  // Hosting needs KYC: hosts who can't be (or stay) live without it.
  hosts_unverified: { $and: [NOT_DELETED, { roles: 'host' }, NOT_VERIFIED] },
  deleted: { status: 'deleted' },
});
const QUEUE_VIEWS = ['all', 'review', 'in_progress', 'verified', 'not_started', 'hosts_unverified', 'deleted'];

/** The latest thing that happened in a person's KYC (falls back to when they joined). */
const LAST_ACTIVITY = { $max: ['$meonKyc.completedAt', '$meonKyc.lastInitiatedAt', '$faceStartedAt', '$kycOverrides.aadhaar.at', '$kycOverrides.face.at', '$createdAt'] };
const QUEUE_SORTS = {
  recent: { lastActivity: -1, _id: -1 },
  oldest: { lastActivity: 1, _id: 1 },
  match: { faceMatchPercent: -1, _id: -1 },
  name: { name: 1, _id: 1 },
  joined: { createdAt: -1, _id: -1 },
};

const escapeRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildQueueFilter = (query, q) => {
  const rules = queueRules();
  const view = QUEUE_VIEWS.includes(query.view) ? query.view : 'all';
  const parts = [];
  // A search in "All" also finds deleted accounts (old phone numbers); an exact provider status (older links) replaces the tab.
  if (query.status) parts.push({ 'meonKyc.status': String(query.status) });
  else if (!(view === 'all' && q)) parts.push(rules[view]);
  if (q) {
    const rx = { $regex: escapeRx(q), $options: 'i' };
    const or = [{ name: rx }, { email: rx }, { phone: rx }, { deletedPhone: rx }, { deletedEmail: rx }];
    if (/^[0-9a-f]{24}$/i.test(q)) or.push({ _id: new mongoose.Types.ObjectId(q) });
    parts.push({ $or: or });
  }
  return parts.length === 1 ? parts[0] : { $and: parts };
};

/** Why a person is where they are, as a code the page words. */
const reasonOf = (u, state, hasSelfie) => {
  const s = u.meonKyc?.status;
  if (state === 'failed') {
    if (u.meonKyc?.failureReason === 'aadhaar_in_use') return 'aadhaar_in_use';
    if (u.aadhaar !== true && u.kycOverrides?.aadhaar?.status === 'failed') return 'aadhaar_failed_admin';
    if (faceFailedByAdminOf(u)) return 'face_failed_admin';
    if (u.face !== true && ((u.faceMatchPercent || 0) > 0 || hasSelfie)) return 'face_mismatch';
    return 'aadhaar_failed';
  }
  if (state === 'in_progress') return u.aadhaar === true ? (hasSelfie || u.faceStartedAt ? 'face_started' : 'face_pending') : 'aadhaar_pending';
  return null;
};

/**
 * GET /admin/kyc
 *   view   all | review (failed: a person must decide) | in_progress | verified | not_started
 *          | hosts_unverified | deleted
 *   q      name, phone, email (also a deleted account's old ones) or user id
 *   sort   recent | oldest | match | name | joined
 *   status older filter: one exact provider status, replacing the tab
 * Rows carry no Aadhaar, PAN or selfie data: only the step flags, dates and match %.
 */
const listKycQueue = async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const q = req.query.q ? String(req.query.q).trim() : '';
    const filter = buildQueueFilter(req.query, q);
    const sort = QUEUE_SORTS[req.query.sort] || QUEUE_SORTS.recent;
    const now = Date.now();

    const [rows, total] = await Promise.all([
      User.aggregate([
        { $match: filter },
        { $addFields: { lastActivity: LAST_ACTIVITY, hasSelfie: { $gt: [{ $strLenCP: { $ifNull: ['$faceUrl', ''] } }, 0] } } },
        { $sort: sort },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: {
          name: 1, email: 1, phone: 1, deletedPhone: 1, deletedEmail: 1, status: 1, profileImage: 1, roles: 1, createdAt: 1,
          aadhaar: 1, face: 1, faceMatchPercent: 1, faceStartedAt: 1, hasSelfie: 1, lastActivity: 1,
          'meonKyc.status': 1, 'meonKyc.lastInitiatedAt': 1, 'meonKyc.completedAt': 1, 'meonKyc.failureReason': 1,
          'hostProfile.tax.updatedAt': 1, kycOverrides: 1,
        } },
      ]),
      User.countDocuments(filter),
    ]);

    const data = rows.map((u) => {
      const state = kycStateOf(u, u.hasSelfie);
      const deleted = u.status === 'deleted';
      return {
        _id: u._id,
        name: u.name || null,
        phone: u.deletedPhone || u.phone || null,
        email: u.deletedEmail || (deleted ? null : u.email) || null,
        deleted,
        suspended: u.status === 'suspended',
        profileImage: u.profileImage || null,
        isHost: (u.roles || []).includes('host'),
        // Saved tax and bank details: they are setting up to host.
        hostSetup: !!u.hostProfile?.tax?.updatedAt,
        joinedAt: u.createdAt || null,
        state,
        reason: reasonOf(u, state, u.hasSelfie),
        aadhaar: {
          done: u.aadhaar === true,
          providerStatus: u.meonKyc?.status || 'not_started',
          startedAt: u.meonKyc?.lastInitiatedAt || null,
          completedAt: u.meonKyc?.completedAt || null,
        },
        face: {
          done: u.face === true,
          attempted: !!(u.hasSelfie || (u.faceMatchPercent || 0) > 0 || u.faceStartedAt || u.face === true),
          // The field defaults to 0: zero means no score yet, not a 0% match.
          matchPercent: (u.faceMatchPercent || 0) > 0 ? u.faceMatchPercent : null,
          startedAt: u.faceStartedAt || null,
        },
        // Steps an admin set by hand (the latest override of each).
        overrides: { aadhaar: u.kycOverrides?.aadhaar?.status || null, face: u.kycOverrides?.face?.status || null },
        lastActivity: u.lastActivity || null,
        stalled: state === 'in_progress' && !!u.lastActivity && new Date(u.lastActivity).getTime() < now - STALLED_DAYS * DAY,
      };
    });

    return res.status(200).json({
      data,
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/kyc/summary — tab counts, where people are stuck, and the face-match bar. */
const kycQueueSummary = async (req, res) => {
  try {
    const now = new Date();
    const rules = queueRules();
    const stalledBefore = new Date(now.getTime() - STALLED_DAYS * DAY);
    const since7 = new Date(now.getTime() - 7 * DAY);
    const count = (match) => [{ $match: match }, { $count: 'n' }];
    const withActivity = (match) => [{ $match: match }, { $addFields: { lastActivity: LAST_ACTIVITY } }];

    const [r] = await User.aggregate([{ $facet: {
      ...Object.fromEntries(QUEUE_VIEWS.map((v) => [`view_${v}`, count(rules[v])])),
      waitingAadhaar: count({ $and: [rules.in_progress, { aadhaar: { $ne: true } }] }),
      waitingFace: count({ $and: [rules.in_progress, { aadhaar: true }] }),
      stalled: [...withActivity(rules.in_progress), { $match: { lastActivity: { $lt: stalledBefore } } }, { $count: 'n' }],
      reviewOldest: [...withActivity(rules.review), { $group: { _id: null, at: { $min: '$lastActivity' } } }],
      started7: count({ $and: [NOT_DELETED, { 'meonKyc.lastInitiatedAt': { $gte: since7 } }] }),
      aadhaarDone7: count({ $and: [NOT_DELETED, { 'meonKyc.completedAt': { $gte: since7 } }] }),
      hostsSetup: count({ $and: [NOT_DELETED, { 'hostProfile.tax.updatedAt': { $exists: true } }, NOT_VERIFIED] }),
    } }]);

    const n = (k) => r[k]?.[0]?.n || 0;
    const views = Object.fromEntries(QUEUE_VIEWS.map((v) => [v, n(`view_${v}`)]));
    const started = views.verified + views.review + views.in_progress;
    return res.status(200).json({
      data: {
        views,
        review: { oldestActivity: r.reviewOldest[0]?.at || null },
        inProgress: { waitingAadhaar: n('waitingAadhaar'), waitingFace: n('waitingFace'), stalled: n('stalled'), stalledDays: STALLED_DAYS },
        verifiedShare: started > 0 ? Math.round((views.verified / started) * 100) : null,
        last7Days: { started: n('started7'), aadhaarDone: n('aadhaarDone7') },
        // Unverified people who already saved tax and bank details to host.
        hostSetupUnverified: n('hostsSetup'),
        // The face-match bar the server uses (FACE_MATCH_MIN_PERCENT); 0 means Razorpay's own yes/no decides.
        faceMinPercent: Number(process.env.FACE_MATCH_MIN_PERCENT || 0),
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export { listKycQueue, kycQueueSummary };
