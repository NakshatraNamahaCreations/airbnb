import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import dayjs from 'dayjs';

import User from '../models/user.model.js';
import Admin from '../models/admin.model.js';
import Listing from '../models/listing.model.js';
import Booking from '../models/booking.model.js';
import Payment from '../models/payment.model.js';
import Feedback from '../models/feedback.model.js';
import Subscription from '../models/subscription.model.js';
import { SUBSCRIPTION_PLANS } from '../constants/payment.js';
import { generateAdminToken } from '../utils/createToken.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';
import { writeAudit } from '../utils/auditLogger.js';
import razorpayService from '../services/razorpay.service.js';
import bookingLifecycle from '../services/bookingLifecycle.service.js';
import hostPlan from '../services/hostPlan.service.js';
import hostAccount from '../services/hostAccount.service.js';
import { markUserDeleted, markUserSuspended, releaseIfDeleted, findEmailOwner } from '../services/userStatus.service.js';

const isOid = (s) => mongoose.Types.ObjectId.isValid(s);

/* -------------------------------------------------------------------------- */
/* AUTH + SELF                                                                */
/* -------------------------------------------------------------------------- */

const adminLogin = async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(422).json({ message: 'email and password required' });
    }
    // Exact match first; then the same address in any letter case.
    const typed = String(email).trim();
    const admin = (await Admin.findOne({ email: typed }))
      || (await Admin.findOne({ email: { $regex: `^${escapeRegex(typed)}$`, $options: 'i' } }));
    if (!admin) return res.status(401).json({ message: 'invalid credentials' });
    if (admin.status === 'suspended') {
      return res.status(403).json({ message: 'admin account suspended' });
    }

    const ok = await bcrypt.compare(String(password), admin.password || '');
    if (!ok) return res.status(401).json({ message: 'invalid credentials' });

    const token = generateAdminToken(res, admin._id, admin.email, admin.tokenVersion ?? 0);
    await Admin.updateOne({ _id: admin._id }, { $set: { lastLoginAt: new Date() } });

    const safeAdmin = { ...admin.toObject() };
    delete safeAdmin.password;
    delete safeAdmin.tokenVersion;

    return res.status(200).json({ message: 'login successful', data: { token, admin: safeAdmin } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const adminLogout = async (req, res) => {
  res.clearCookie('jwt');
  return res.status(200).json({ message: 'logged out' });
};

const getMe = async (req, res) => {
  try {
    const admin = await Admin.findById(req.adminId).select('-password -tokenVersion').lean();
    if (!admin) return res.status(404).json({ message: 'admin not found' });
    return res.status(200).json({ message: 'admin profile fetched successfully', data: admin });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * PATCH /admin/me — { name?, phone?, password?, currentPassword? }
 * A new password needs the current one (422 `wrong_password` if it's wrong;
 * not 401, which the console treats as "signed out"). Changing it signs out
 * every other session; this browser gets a fresh `token` in the response.
 */
const updateMe = async (req, res) => {
  try {
    const { name, phone, password, currentPassword } = req.body || {};
    const updates = {};
    if (typeof name === 'string') updates.name = name.trim().slice(0, 120);
    if (typeof phone === 'string') updates.phone = phone.trim().slice(0, 20);

    const changingPassword = typeof password === 'string' && password.length > 0;
    if (changingPassword) {
      if (password.length < 8) {
        return res.status(422).json({ code: 'weak_password', message: 'The new password must be at least 8 characters' });
      }
      const current = await Admin.findById(req.adminId).select('password').lean();
      const ok = current && typeof currentPassword === 'string'
        && await bcrypt.compare(currentPassword, current.password || '');
      if (!ok) return res.status(422).json({ code: 'wrong_password', message: 'Your current password is not right' });
      if (await bcrypt.compare(password, current.password || '')) {
        return res.status(422).json({ code: 'same_password', message: 'The new password is the same as the current one' });
      }
      updates.password = await bcrypt.hash(password, 10);
      updates.passwordChangedAt = new Date();
    }

    const admin = await Admin.findByIdAndUpdate(
      req.adminId,
      { $set: updates, ...(changingPassword ? { $inc: { tokenVersion: 1 } } : {}) },
      { new: true },
    ).select('-password');
    if (!admin) return res.status(404).json({ message: 'admin not found' });

    // Older sessions now fail the version check; keep this browser signed in.
    const token = changingPassword ? generateAdminToken(res, admin._id, admin.email, admin.tokenVersion) : undefined;
    const safe = admin.toObject();
    delete safe.tokenVersion;

    await writeAudit(req, {
      action: 'admin.self.update',
      target: { model: 'Admin', id: admin._id },
      payload: { fields: Object.keys(updates).filter((f) => f !== 'passwordChangedAt'), ...(changingPassword ? { otherSessionsEnded: true } : {}) },
    });
    return res.status(200).json({ message: 'updated', data: safe, ...(token ? { token } : {}) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * POST /admin/me/sign-out-everywhere — ends every session of this admin,
 * including on other devices, and returns a fresh `token` for this browser.
 */
const signOutEverywhere = async (req, res) => {
  try {
    const admin = await Admin.findByIdAndUpdate(req.adminId, { $inc: { tokenVersion: 1 } }, { new: true }).select('email tokenVersion');
    if (!admin) return res.status(404).json({ message: 'admin not found' });
    const token = generateAdminToken(res, admin._id, admin.email, admin.tokenVersion);
    await writeAudit(req, { action: 'admin.sessions_revoked', target: { model: 'Admin', id: admin._id }, payload: { by: 'self' } });
    return res.status(200).json({ message: 'signed out everywhere else', data: { token } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* USERS                                                                      */
/* -------------------------------------------------------------------------- */

const getUserById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    // Identity documents and the selfie are only shown on the KYC review
    // screen, where viewing them is audited.
    const user = await User.findById(id)
      .select('-meonKyc.aadhaar -meonKyc.pan -meonKyc.lastResponse -meonKyc.redirectUrl -faceUrl')
      .lean();
    if (!user) return res.status(404).json({ message: 'user not found' });
    // Tax and bank details have their own endpoint (masked, reveal audited).
    if (user.hostProfile) { delete user.hostProfile.tax; delete user.hostProfile.payoutDetails; }

    const [bookings, listingsOwned, reviews] = await Promise.all([
      Booking.countDocuments({ guestId: id }),
      Listing.countDocuments({ hostId: id }),
      Feedback.countDocuments({ user: id }),
    ]);

    return res.status(200).json({
      data: { user, stats: { bookings, listingsOwned, reviews } },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const allowed = ['name', 'email', 'dateOfBirth', 'status', 'roles', 'suspensionReason'];
    const updates = {};
    for (const k of allowed) if (req.body[k] !== undefined) updates[k] = req.body[k];

    const current = await User.findById(id).select('status').lean();
    if (!current) return res.status(404).json({ message: 'user not found' });
    // A deleted account has released its phone/email (they may already belong
    // to a new account), so it cannot be edited or brought back.
    if (current.status === 'deleted') {
      return res.status(409).json({ code: 'user_deleted', message: 'Deleted accounts cannot be edited or reactivated' });
    }

    if (updates.email !== undefined && await findEmailOwner(updates.email, id)) {
      return res.status(409).json({ code: 'email_in_use', message: 'email already used by another user' });
    }

    // Status changes go through the same paths as the dedicated endpoints so
    // sessions are revoked and identifiers released consistently.
    const nextStatus = updates.status;
    delete updates.status;
    const becomingSuspended = nextStatus === 'suspended' && current.status !== 'suspended';
    // Closing a host here follows the same rules as the dedicated endpoints.
    const plan = nextStatus === 'deleted' || becomingSuspended
      ? await closurePlan(id, req.body?.upcomingBookings)
      : null;
    if (plan?.error) return res.status(422).json(plan.error);

    if (nextStatus === 'deleted') {
      if (Object.keys(updates).length) await User.updateOne({ _id: id }, { $set: updates }, { runValidators: true });
      const user = await markUserDeleted(id, { by: 'admin' });
      const closure = await closeHost(req, id, 'deleted', plan);
      await writeAudit(req, { action: 'user.delete', target: { model: 'User', id }, payload: closure });
      return res.status(200).json({ message: 'updated', data: user, closure });
    }

    const $unset = {};
    if (nextStatus === 'active') {
      updates.status = 'active';
      $unset.suspendedAt = '';
      if (updates.suspensionReason === undefined) $unset.suspensionReason = '';
    }
    if (nextStatus === 'suspended') {
      updates.status = 'suspended';
      if (becomingSuspended) updates.suspendedAt = new Date();
    }

    const ops = { $set: updates };
    if (Object.keys($unset).length) ops.$unset = $unset;
    if (becomingSuspended) ops.$inc = { tokenVersion: 1 };

    const user = await User.findByIdAndUpdate(id, ops, { new: true, runValidators: true });
    if (!user) return res.status(404).json({ message: 'user not found' });

    let closure;
    if (becomingSuspended) closure = await closeHost(req, id, 'suspended', plan);
    if (nextStatus === 'active' && current.status === 'suspended') {
      closure = { listingsShown: await hostAccount.showListings(id) };
    }

    await writeAudit(req, { action: 'user.update', target: { model: 'User', id }, payload: { fields: Object.keys(updates), ...(closure || {}) } });
    return res.status(200).json({ message: 'updated', data: user, ...(closure ? { closure } : {}) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* Closing a host: suspend or delete                                          */
/* -------------------------------------------------------------------------- */

const UPCOMING_CHOICES = ['keep', 'cancel'];

/**
 * When a host with upcoming paid stays is suspended or deleted, the admin
 * must say what happens to those stays: 'keep' (guests still arrive, the host
 * is paid as usual) or 'cancel' (each is cancelled with a full refund).
 * Returns { error } (send as 422) or { impact, choice }.
 */
const closurePlan = async (userId, rawChoice) => {
  const impact = await hostAccount.impact(userId);
  if (impact.upcoming === 0) return { impact, choice: null };
  if (!UPCOMING_CHOICES.includes(rawChoice)) {
    return {
      error: {
        code: 'upcoming_bookings_choice_required',
        message: `This host has ${impact.upcoming} upcoming paid booking${impact.upcoming === 1 ? '' : 's'}. Say whether to keep them or cancel and refund them.`,
        impact,
      },
    };
  }
  return { impact, choice: rawChoice };
};

/** Hide the host's listings, then keep or cancel their upcoming stays. */
const closeHost = async (req, userId, reason, plan) => {
  const listingsHidden = await hostAccount.hideListings(userId, reason);
  const outcome = plan.choice === 'cancel'
    ? await hostAccount.cancelUpcoming(userId, { adminId: req.adminId, reason: `Host account ${reason}` })
    : { cancelled: 0, failed: [] };
  return {
    listingsHidden,
    upcoming: plan.impact.upcoming,
    upcomingBookings: plan.choice,
    cancelled: outcome.cancelled,
    failedToCancel: outcome.failed,
    inProgressKept: plan.impact.inProgress,
  };
};

/** GET /admin/users/:id/host-impact — what suspending or deleting would touch. */
const getHostImpact = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    if (!(await User.exists({ _id: id }))) return res.status(404).json({ message: 'user not found' });
    return res.status(200).json({ data: await hostAccount.impact(id) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** POST /admin/users/:id/suspend — { reason, upcomingBookings?: 'keep' | 'cancel' } */
const suspendUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { reason, upcomingBookings } = req.body || {};
    const current = await User.findById(id).select('status').lean();
    if (!current) return res.status(404).json({ message: 'user not found' });
    if (current.status === 'deleted') {
      return res.status(409).json({ code: 'user_deleted', message: 'Deleted accounts cannot be suspended' });
    }
    const plan = await closurePlan(id, upcomingBookings);
    if (plan.error) return res.status(422).json(plan.error);

    const user = await markUserSuspended(id, reason);
    if (!user) return res.status(404).json({ message: 'user not found' });
    const closure = await closeHost(req, id, 'suspended', plan);
    await writeAudit(req, { action: 'user.suspend', target: { model: 'User', id }, payload: { reason, ...closure } });
    return res.status(200).json({ message: 'user suspended', data: user, closure });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const activateUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    // Deleted accounts stay deleted: their phone/email were released and may
    // already belong to a new account.
    const user = await User.findOneAndUpdate(
      { _id: id, status: { $ne: 'deleted' } },
      { $set: { status: 'active' }, $unset: { suspendedAt: '', suspensionReason: '' } },
      { new: true },
    );
    if (!user) {
      const exists = await User.exists({ _id: id });
      return exists
        ? res.status(409).json({ code: 'user_deleted', message: 'Deleted accounts cannot be reactivated' })
        : res.status(404).json({ message: 'user not found' });
    }
    // Listings hidden by the suspension come back; ones the host or an admin
    // paused stay paused (their own status was never touched).
    const listingsShown = await hostAccount.showListings(id);
    await writeAudit(req, { action: 'user.activate', target: { model: 'User', id }, payload: { listingsShown } });
    return res.status(200).json({ message: 'user activated', data: user, listingsShown });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** DELETE /admin/users/:id — body or query { upcomingBookings?: 'keep' | 'cancel' } */
const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    if (!(await User.exists({ _id: id }))) return res.status(404).json({ message: 'user not found' });
    const plan = await closurePlan(id, req.body?.upcomingBookings ?? req.query?.upcomingBookings);
    if (plan.error) return res.status(422).json(plan.error);

    const user = await markUserDeleted(id, { by: 'admin' });
    if (!user) return res.status(404).json({ message: 'user not found' });
    const closure = await closeHost(req, id, 'deleted', plan);
    await writeAudit(req, { action: 'user.delete', target: { model: 'User', id }, payload: closure });
    return res.status(200).json({ message: 'user deleted (soft)', data: user, closure });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

// Admin creates a new host User directly (no OTP, no self-signup).
// Host does not log in themselves — admin manages everything on their behalf.
const createHost = async (req, res) => {
  try {
    const { phone, name, email, dateOfBirth } = req.body || {};

    if (!phone || !name || !email || !dateOfBirth) {
      return res.status(422).json({
        message: 'phone, name, email, dateOfBirth are required',
      });
    }

    const normalizedPhone = String(phone).replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^[6-9]\d{9}$/.test(normalizedPhone)) {
      return res.status(422).json({ message: 'invalid Indian mobile number' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(422).json({ message: 'invalid email' });
    }

    const dob = new Date(dateOfBirth);
    if (Number.isNaN(dob.getTime())) {
      return res.status(422).json({ message: 'invalid dateOfBirth' });
    }

    const findOwner = () => User.findOne({ $or: [{ phone: normalizedPhone }, { email: normalizedEmail }] }).lean();
    let existing = await findOwner();
    if (existing && await releaseIfDeleted(existing)) existing = await findOwner();
    if (existing) {
      return res.status(409).json({
        message: 'user with this phone or email already exists. Use /admin/users/:id/upgrade-to-host instead.',
        data: { existingUserId: existing._id },
      });
    }

    const user = await User.create({
      phone: normalizedPhone,
      name: String(name).trim(),
      email: normalizedEmail,
      dateOfBirth: dob,
      roles: ['guest', 'host'],
    });

    await writeAudit(req, {
      action: 'host.create',
      target: { model: 'User', id: user._id },
      payload: { phone: normalizedPhone, email: normalizedEmail },
    });

    return res.status(201).json({ message: 'host created', data: user });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

// Admin edits an existing host. Only users with the `host` role can be edited here.
// For non-host edits, use PATCH /admin/users/:id.
const updateHost = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const existing = await User.findById(id);
    if (!existing) return res.status(404).json({ message: 'host not found' });
    if (!existing.roles?.includes('host')) {
      return res.status(400).json({ message: 'user is not a host. Use /admin/users/:id for non-hosts.' });
    }

    const updates = {};

    if (req.body.name !== undefined) updates.name = String(req.body.name).trim();

    if (req.body.email !== undefined) {
      const normalizedEmail = String(req.body.email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        return res.status(422).json({ message: 'invalid email' });
      }
      const dup = await User.findOne({ email: normalizedEmail, _id: { $ne: id } }).lean();
      if (dup && !(await releaseIfDeleted(dup))) return res.status(409).json({ message: 'email already used by another user' });
      updates.email = normalizedEmail;
    }

    if (req.body.phone !== undefined) {
      const normalizedPhone = String(req.body.phone).replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
      if (!/^[6-9]\d{9}$/.test(normalizedPhone)) {
        return res.status(422).json({ message: 'invalid Indian mobile number' });
      }
      const dup = await User.findOne({ phone: normalizedPhone, _id: { $ne: id } }).lean();
      if (dup && !(await releaseIfDeleted(dup))) return res.status(409).json({ message: 'phone already used by another user' });
      updates.phone = normalizedPhone;
    }

    if (req.body.dateOfBirth !== undefined) {
      const dob = new Date(req.body.dateOfBirth);
      if (Number.isNaN(dob.getTime())) {
        return res.status(422).json({ message: 'invalid dateOfBirth' });
      }
      updates.dateOfBirth = dob;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(200).json({ message: 'no_changes', data: existing });
    }

    const updated = await User.findByIdAndUpdate(id, { $set: updates }, { new: true, runValidators: true });

    await writeAudit(req, {
      action: 'host.update',
      target: { model: 'User', id },
      payload: { fields: Object.keys(updates) },
    });

    return res.status(200).json({ message: 'host updated', data: updated });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const upgradeToHost = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const user = await User.findByIdAndUpdate(id, { $addToSet: { roles: 'host' } }, { new: true });
    if (!user) return res.status(404).json({ message: 'user doesnt exist' });

    await writeAudit(req, { action: 'user.upgrade_to_host', target: { model: 'User', id } });
    return res.status(200).json({ message: 'user became host successfully', data: user });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const downgradeFromHost = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const user = await User.findByIdAndUpdate(id, { $pull: { roles: 'host' } }, { new: true });
    if (!user) return res.status(404).json({ message: 'user not found' });
    await writeAudit(req, { action: 'user.downgrade_from_host', target: { model: 'User', id } });
    return res.status(200).json({ message: 'host role removed', data: user });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const getUserBookings = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { page, limit, skip, sort } = parsePagination(req.query);
    const filter = { guestId: id };
    if (req.query.status) filter.status = req.query.status;

    const [items, total] = await Promise.all([
      Booking.find(filter).populate('listingId', 'title imageUrls').sort(sort).skip(skip).limit(limit).lean(),
      Booking.countDocuments(filter),
    ]);
    return res.status(200).json({ data: items, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* SUBSCRIPTIONS — read                                                       */
/* -------------------------------------------------------------------------- */

/**
 * GET /admin/users/:id/subscription
 *
 * Returns the current subscription state for any user (read-only).
 * Mirrors /subscriptions/me but for an arbitrary user id + includes
 * admin-grant metadata.
 */
const getUserSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const user = await User.findById(id).select('_id name email phone').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const now = new Date();
    const active = await Subscription.findOne({
      userId: id,
      status: 'active',
      activeUntil: { $gt: now },
    })
      .sort({ activeUntil: -1 })
      .populate('grantedByAdminId', 'email name role')
      .lean();

    if (active) {
      return res.status(200).json({
        data: {
          user,
          subscription: {
            _id: active._id,
            status: 'active',
            plan: active.plan,
            activeUntil: active.activeUntil,
            activeFrom: active.activeFrom,
            source: active.source || 'razorpay',
            grantedByAdmin: active.grantedByAdminId || null,
            grantReason: active.grantReason || null,
            lastPaymentAt: active.lastPaymentAt || null,
            amountPaise: active.amountPaise,
            currency: active.currency,
          },
        },
      });
    }

    // No active sub — return the most recent one (for "expired" display) or none.
    const latest = await Subscription.findOne({ userId: id })
      .sort({ updatedAt: -1 })
      .populate('grantedByAdminId', 'email name role')
      .lean();

    if (!latest) {
      return res.status(200).json({
        data: { user, subscription: { status: 'none', plan: null, activeUntil: null } },
      });
    }

    const status = latest.activeUntil && latest.activeUntil <= now ? 'expired' : latest.status;
    return res.status(200).json({
      data: {
        user,
        subscription: {
          _id: latest._id,
          status,
          plan: latest.plan,
          activeUntil: latest.activeUntil || null,
          activeFrom: latest.activeFrom || null,
          source: latest.source || 'razorpay',
          grantedByAdmin: latest.grantedByAdminId || null,
          grantReason: latest.grantReason || null,
          lastPaymentAt: latest.lastPaymentAt || null,
          amountPaise: latest.amountPaise,
          currency: latest.currency,
        },
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* PREMIUM GRANTS                                                             */
/* -------------------------------------------------------------------------- */

/**
 * POST /admin/users/:id/grant-premium
 *
 * Admin grants (or extends) a subscription for a user without a Razorpay
 * payment. `durationDays` defaults to the plan's standard length.
 *
 * If the user has an active subscription, this EXTENDS `activeUntil` by
 * `durationDays`. Otherwise it creates a fresh `Subscription` row marked
 * `source: 'admin_grant'`. Every call is captured in the audit log as
 * `subscription.grant`.
 */
const grantPremium = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });

    const user = await User.findById(id).select('_id status').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });
    if (user.status === 'deleted') {
      return res.status(400).json({ message: 'user is deleted' });
    }

    const planId = req.body?.plan || 'premium_monthly';
    const plan = SUBSCRIPTION_PLANS[planId];
    if (!plan) return res.status(422).json({ message: `unknown plan: ${planId}` });

    const durationDays = Number.parseInt(req.body?.durationDays, 10) || plan.durationDays;
    if (durationDays < 1 || durationDays > 3650) {
      return res.status(422).json({ message: 'durationDays must be 1..3650' });
    }
    const reason = String(req.body?.reason || '').trim();

    const now = new Date();
    const addMs = durationDays * 24 * 60 * 60 * 1000;

    // If there's an active subscription, extend it. Otherwise create a fresh one.
    const active = await Subscription.findOne({
      userId: id,
      status: 'active',
      activeUntil: { $gt: now },
    }).sort({ activeUntil: -1 });

    let sub;
    let extended = false;

    if (active) {
      active.activeUntil = new Date(active.activeUntil.getTime() + addMs);
      // Carry the grant metadata onto the extension event.
      active.grantedByAdminId = req.adminId;
      if (reason) active.grantReason = reason;
      // If the row was originally razorpay-sourced, keep source as-is; if it was
      // already an admin_grant, that's fine too.
      await active.save();
      sub = active;
      extended = true;
    } else {
      sub = await Subscription.create({
        userId: id,
        plan: plan.id,
        amountPaise: 0,            // no money changed hands
        currency: plan.currency,
        status: 'active',
        source: 'admin_grant',
        grantedByAdminId: req.adminId,
        grantReason: reason,
        activeFrom: now,
        activeUntil: new Date(now.getTime() + addMs),
      });
    }

    await writeAudit(req, {
      action: 'subscription.grant',
      target: { model: 'User', id },
      payload: {
        plan: plan.id,
        durationDays,
        extended,
        activeUntil: sub.activeUntil,
        subscriptionId: String(sub._id),
        reason,
      },
    });

    return res.status(200).json({
      message: extended ? 'premium extended' : 'premium granted',
      data: {
        userId: id,
        subscriptionId: String(sub._id),
        plan: sub.plan,
        status: sub.status,
        activeUntil: sub.activeUntil,
        extended,
        source: sub.source,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* LISTINGS (admin views)                                                     */
/* -------------------------------------------------------------------------- */

const approveListing = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const listing = await Listing.findByIdAndUpdate(
      id,
      // Approving publishes the listing: set it 'active' so it is live and
      // searchable by default (approval metadata is still recorded).
      { $set: { status: 'active', approvedAt: new Date(), approvedByAdminId: req.adminId }, $unset: { rejectionReason: '' } },
      { new: true },
    );
    if (!listing) return res.status(404).json({ message: 'listing not found' });
    await writeAudit(req, { action: 'listing.approve', target: { model: 'Listing', id } });
    return res.status(200).json({ message: 'approved', data: listing });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const rejectListing = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { reason } = req.body || {};
    const listing = await Listing.findByIdAndUpdate(
      id,
      { $set: { status: 'rejected', rejectionReason: reason || '' } },
      { new: true },
    );
    if (!listing) return res.status(404).json({ message: 'listing not found' });
    await writeAudit(req, { action: 'listing.reject', target: { model: 'Listing', id }, payload: { reason } });
    return res.status(200).json({ message: 'rejected', data: listing });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const pauseListing = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const listing = await Listing.findByIdAndUpdate(id, { $set: { status: 'paused' } }, { new: true });
    if (!listing) return res.status(404).json({ message: 'listing not found' });
    await writeAudit(req, { action: 'listing.pause', target: { model: 'Listing', id } });
    return res.status(200).json({ message: 'paused', data: listing });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const activateListing = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const listing = await Listing.findByIdAndUpdate(id, { $set: { status: 'active' } }, { new: true });
    if (!listing) return res.status(404).json({ message: 'listing not found' });
    await writeAudit(req, { action: 'listing.activate', target: { model: 'Listing', id } });
    return res.status(200).json({ message: 'activated', data: listing });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* BOOKINGS (admin views)                                                     */
/* -------------------------------------------------------------------------- */

// GET /admin/bookings/:id is in bookingAdmin.controller.js.

const cancelBookingByAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { reason, refundMode } = req.body || {};

    // Cancels and refunds in one step. Default is a full refund (the platform
    // cancelled, not the guest); pass refundMode 'policy' or 'none' to differ.
    let result;
    try {
      result = await bookingLifecycle.cancelBooking({
        bookingId: id,
        by: 'admin',
        adminId: req.adminId,
        reason,
        refundMode,
      });
    } catch (err) {
      if (err?.statusCode) {
        return res.status(err.statusCode).json({ code: err.code, message: err.message });
      }
      throw err;
    }
    const { booking, refundPaise } = result;

    await writeAudit(req, { action: 'booking.cancel', target: { model: 'Booking', id }, payload: { reason, refundMode: refundMode || 'full', refundPaise } });
    return res.status(200).json({ message: 'booking cancelled', data: booking, refundAmount: refundPaise });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* PAYMENTS                                                                   */
/* -------------------------------------------------------------------------- */

// GET /admin/payments and /admin/payments/summary are in paymentAdmin.controller.js.

// GET /admin/payments/:id is in paymentAdmin.controller.js.

const refundPayment = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { amount, reason, bearer } = req.body || {};
    if (!amount || amount <= 0) return res.status(422).json({ message: 'amount required' });

    const payment = await Payment.findById(id);
    if (!payment) return res.status(404).json({ message: 'payment not found' });
    // For a booking payment the admin decides who pays for the refund: the
    // host (their earnings drop) or the platform (the host keeps their share).
    if (payment.bookingId && !['host', 'platform'].includes(bearer)) {
      return res.status(422).json({ message: 'bearer must be host or platform: who pays for this refund' });
    }
    if (!payment.razorpayPaymentId) {
      return res.status(422).json({ message: 'payment has no razorpayPaymentId — cannot refund' });
    }

    const newRefunded = (payment.refundedAmount || 0) + Number(amount);
    if (newRefunded > payment.amount) {
      return res.status(422).json({ message: 'refund exceeds captured amount' });
    }

    // Call Razorpay first; only mutate local state if the gateway accepts.
    let refundResponse;
    try {
      refundResponse = await razorpayService.refundPayment({
        paymentId: payment.razorpayPaymentId,
        amountPaise: Number(amount),
        notes: { paymentId: String(payment._id), reason: reason || '', actorAdminId: String(req.adminId) },
        speed: 'normal',
      });
    } catch (err) {
      return res.status(502).json({ message: 'razorpay refund failed', details: err?.message });
    }

    await bookingLifecycle.recordRefundOnPayment({
      razorpayPaymentId: payment.razorpayPaymentId,
      refundId: refundResponse.id,
      amountPaise: Number(amount),
      reason,
      status: refundResponse.status,
      adminId: req.adminId,
    });
    const updated = await Payment.findById(id);

    // Keep the booking in step, so the guest sees the refund, and recompute
    // the host's share on what the guest still paid.
    if (updated.bookingId) {
      await Booking.updateOne(
        { _id: updated.bookingId },
        { $set: { refundStatus: refundResponse.status || 'initiated', razorpayRefundId: refundResponse.id } },
      );
      await bookingLifecycle.resettleAfterRefund(updated.bookingId, {
        platformBornePaise: bearer === 'platform' ? Number(amount) : 0,
      });
    }

    // A host-plan payment: a full refund ends that plan period, and a credit
    // note is issued against its invoice.
    let plan = null;
    if (updated.meta?.kind === 'subscription' && updated.meta?.subscriptionId) {
      plan = await hostPlan.applyRefund({
        subscriptionId: updated.meta.subscriptionId,
        totalRefundedPaise: updated.refundedAmount || 0,
      });
    }

    await writeAudit(req, { action: 'payment.refund', target: { model: 'Payment', id }, payload: { amount, reason, bearer: bearer || null, razorpayRefundId: refundResponse.id, planCancelled: plan?.cancelled || false } });
    return res.status(200).json({ message: 'refund initiated', data: updated });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* FEEDBACKS                                                                  */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* KYC                                                                        */
/* -------------------------------------------------------------------------- */

// GET /admin/kyc and /admin/kyc/summary are in kycAdmin.controller.js.

/* -------------------------------------------------------------------------- */
/* AUDIT LOG                                                                  */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* DASHBOARD                                                                  */
/* -------------------------------------------------------------------------- */

const dashboardOverview = async (req, res) => {
  try {
    const startOfMonth = dayjs().startOf('month').toDate();
    const startOfDay = dayjs().startOf('day').toDate();

    const [
      usersTotal, usersNewMonth,
      adminsTotal,
      listingsTotal, listingsActive, listingsPending, listingsRejected,
      bookingsTotal, bookingsPending, bookingsAccepted, bookingsRejected, bookingsToday,
      revenueAgg, revenueMonthAgg, revenueTodayAgg, subscriptionAgg,
      reviewsAgg,
    ] = await Promise.all([
      User.countDocuments({ status: { $ne: 'deleted' } }),
      User.countDocuments({ createdAt: { $gte: startOfMonth } }),
      Admin.countDocuments({}),
      Listing.countDocuments({}),
      Listing.countDocuments({ status: 'active' }),
      Listing.countDocuments({ status: 'pending_review' }),
      Listing.countDocuments({ status: 'rejected' }),
      Booking.countDocuments({}),
      Booking.countDocuments({ status: 'pending' }),
      Booking.countDocuments({ status: 'accepted' }),
      Booking.countDocuments({ status: 'rejected' }),
      Booking.countDocuments({ createdAt: { $gte: startOfDay } }),
      Payment.aggregate([{ $match: { status: { $in: ['captured', 'partially_refunded'] } } }, { $group: { _id: null, total: { $sum: { $subtract: ['$amount', '$refundedAmount'] } } } }]),
      Payment.aggregate([{ $match: { status: { $in: ['captured', 'partially_refunded'] }, createdAt: { $gte: startOfMonth } } }, { $group: { _id: null, total: { $sum: { $subtract: ['$amount', '$refundedAmount'] } } } }]),
      Payment.aggregate([{ $match: { status: { $in: ['captured', 'partially_refunded'] }, createdAt: { $gte: startOfDay } } }, { $group: { _id: null, total: { $sum: { $subtract: ['$amount', '$refundedAmount'] } } } }]),
      Payment.aggregate([{ $match: { status: { $in: ['captured', 'partially_refunded'] }, 'meta.kind': 'subscription' } }, { $group: { _id: null, total: { $sum: { $subtract: ['$amount', '$refundedAmount'] } } } }]),
      Feedback.aggregate([{ $group: { _id: null, total: { $sum: 1 }, avg: { $avg: '$rating' } } }]),
    ]);

    // Payments are stored in paise; the dashboard reports rupees.
    const rupees = (agg) => Math.round(agg[0]?.total || 0) / 100;
    const totalInr = rupees(revenueAgg);
    const subscriptionsInr = rupees(subscriptionAgg);

    return res.status(200).json({
      data: {
        users:    { total: usersTotal, newThisMonth: usersNewMonth },
        admins:   { total: adminsTotal },
        listings: { total: listingsTotal, active: listingsActive, pendingReview: listingsPending, rejected: listingsRejected },
        bookings: { total: bookingsTotal, pending: bookingsPending, accepted: bookingsAccepted, rejected: bookingsRejected, today: bookingsToday },
        revenue:  {
          // Money collected, net of refunds: guest booking payments (most of
          // which is owed on to hosts) plus host plan payments.
          totalInr,
          monthInr: rupees(revenueMonthAgg),
          todayInr: rupees(revenueTodayAgg),
          subscriptionsInr,
          bookingsInr: Math.round((totalInr - subscriptionsInr) * 100) / 100,
        },
        reviews:  { total: reviewsAgg[0]?.total || 0, avgRating: reviewsAgg[0]?.avg || 0 },
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export {
  // auth & self
  adminLogin, adminLogout, getMe, updateMe, signOutEverywhere,
  // admins: see adminManage.controller.js
  // users
  getUserById, updateUser, suspendUser, activateUser, deleteUser, getHostImpact,
  upgradeToHost, downgradeFromHost, getUserBookings, createHost, updateHost,
  grantPremium, getUserSubscription,
  // listings
  approveListing, rejectListing, pauseListing, activateListing,
  // bookings
  cancelBookingByAdmin,
  // payments
  refundPayment,
  // feedbacks
  // kyc
  // audit + dashboard
  dashboardOverview,
};
