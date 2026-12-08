/**
 * Managing console admins (super_admin only).
 *
 * Guards against locking everyone out:
 * - nobody can change their own role or status, or delete themselves here
 *   (their own name, phone and password are edited on /admin/me);
 * - the last *active* super admin can't be demoted, suspended or deleted.
 *
 * Passwords are never written to the audit log; a reset is recorded as
 * `passwordReset: true`.
 */
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';

import Admin from '../models/admin.model.js';
import AuditLog from '../models/auditLog.model.js';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';
import { writeAudit } from '../utils/auditLogger.js';
import { SENSITIVE_ACTIONS } from './auditAdmin.controller.js';

const ROLES = ['super_admin', 'admin', 'support'];
const STATUSES = ['active', 'suspended'];
const MIN_PASSWORD = 8;
const DAY_MS = 24 * 3600 * 1000;

const isOid = (id) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id) && /^[a-f0-9]{24}$/i.test(id);
const fail = (res, status, code, message) => res.status(status).json({ code, message });
const sameEmail = (email) => ({ email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' } });

/** Other active super admins besides `id`. */
const otherActiveSuperAdmins = (id) =>
  Admin.countDocuments({ _id: { $ne: id }, role: 'super_admin', status: 'active' });

/** Audit activity for these admins: last action, actions in 7 days, private data opened in 30 days. */
const activityFor = async (ids) => {
  if (!ids.length) return new Map();
  const now = Date.now();
  const rows = await AuditLog.aggregate([
    { $match: { actorAdminId: { $in: ids } } },
    {
      $group: {
        _id: '$actorAdminId',
        lastActionAt: { $max: '$createdAt' },
        total: { $sum: 1 },
        week: { $sum: { $cond: [{ $gte: ['$createdAt', new Date(now - 7 * DAY_MS)] }, 1, 0] } },
        sensitive30: {
          $sum: {
            $cond: [
              { $and: [{ $gte: ['$createdAt', new Date(now - 30 * DAY_MS)] }, { $in: ['$action', SENSITIVE_ACTIONS] }] },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
};

const SAFE_FIELDS = '_id email name phone role status lastLoginAt createdAt updatedAt';

/* -------------------------------------------------------------------------- */

/** GET /admin/admins — each row adds `activity`. Query: q, role, status, page, limit. */
export const listAdmins = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filter = {};
    const q = String(req.query.q || '').trim().slice(0, 100);
    if (q) {
      const re = { $regex: escapeRegex(q), $options: 'i' };
      filter.$or = [{ email: re }, { name: re }, { phone: re }];
    }
    if (ROLES.includes(req.query.role)) filter.role = req.query.role;
    if (STATUSES.includes(req.query.status)) filter.status = req.query.status;

    const [items, total] = await Promise.all([
      // Super admins first, then by name, so the people who can change things lead.
      Admin.aggregate([
        { $match: filter },
        { $addFields: { _rank: { $indexOfArray: [ROLES, '$role'] }, _name: { $toLower: { $ifNull: ['$name', '$email'] } } } },
        { $sort: { _rank: 1, status: 1, _name: 1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: { password: 0, tokenVersion: 0, _rank: 0, _name: 0, __v: 0 } },
      ]),
      Admin.countDocuments(filter),
    ]);
    const activity = await activityFor(items.map((a) => a._id));
    const data = items.map((a) => {
      const act = activity.get(String(a._id));
      return {
        ...a,
        activity: {
          lastActionAt: act?.lastActionAt || null,
          totalActions: act?.total || 0,
          actions7Days: act?.week || 0,
          privateData30Days: act?.sensitive30 || 0,
        },
      };
    });
    return res.status(200).json({ data, pagination: buildPaginationMeta(total, page, limit) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/admins/summary — counts for the page's cards and role panel. */
export const adminsSummary = async (req, res) => {
  try {
    const weekAgo = new Date(Date.now() - 7 * DAY_MS);
    const [admins, actedThisWeek] = await Promise.all([
      Admin.find().select('role status lastLoginAt').lean(),
      AuditLog.distinct('actorAdminId', { createdAt: { $gte: weekAgo } }),
    ]);
    const acted = new Set(actedThisWeek.map(String));
    const byRole = Object.fromEntries(ROLES.map((r) => [r, { active: 0, suspended: 0 }]));
    let signedInThisWeek = 0;
    let neverSignedIn = 0;
    let activeThisWeek = 0;
    for (const a of admins) {
      if (byRole[a.role]) byRole[a.role][a.status === 'suspended' ? 'suspended' : 'active'] += 1;
      const signedIn = a.lastLoginAt && new Date(a.lastLoginAt) >= weekAgo;
      if (signedIn) signedInThisWeek += 1;
      if (!a.lastLoginAt) neverSignedIn += 1;
      if (signedIn || acted.has(String(a._id))) activeThisWeek += 1;
    }
    return res.status(200).json({
      data: {
        total: admins.length,
        active: admins.filter((a) => a.status !== 'suspended').length,
        suspended: admins.filter((a) => a.status === 'suspended').length,
        byRole,
        signedInThisWeek,
        activeThisWeek,
        neverSignedIn,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** POST /admin/admins — { email, password, name?, phone?, role } */
export const createAdmin = async (req, res) => {
  try {
    const { password, name, phone, role = 'admin' } = req.body || {};
    const email = String(req.body?.email || '').trim();
    if (!email || !password) return fail(res, 422, 'missing_fields', 'Email and password are required');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 422, 'invalid_email', 'Enter a valid email address');
    if (String(password).length < MIN_PASSWORD) return fail(res, 422, 'weak_password', `The password must be at least ${MIN_PASSWORD} characters`);
    if (!ROLES.includes(role)) return fail(res, 422, 'invalid_role', 'Pick a valid role');
    if (await Admin.exists(sameEmail(email))) return fail(res, 409, 'admin_exists', 'An admin with this email already exists');

    const admin = await Admin.create({
      email,
      password: await bcrypt.hash(String(password), 10),
      name: typeof name === 'string' ? name.trim() : undefined,
      phone: typeof phone === 'string' ? phone.trim() : undefined,
      role,
    });
    const safe = admin.toObject();
    delete safe.password;
    delete safe.tokenVersion;

    await writeAudit(req, { action: 'admin.create', target: { model: 'Admin', id: admin._id }, payload: { email, role } });
    return res.status(201).json({ message: 'admin created', data: safe });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** PATCH /admin/admins/:id — { name?, phone?, role?, status?, password?, reason? } */
export const updateAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return fail(res, 400, 'invalid_id', 'invalid id');
    const current = await Admin.findById(id).select(SAFE_FIELDS).lean();
    if (!current) return fail(res, 404, 'not_found', 'admin not found');

    const { name, phone, role, password, status } = req.body || {};
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
    const updates = {};
    if (typeof name === 'string') updates.name = name.trim();
    if (typeof phone === 'string') updates.phone = phone.trim();
    if (role !== undefined && role !== current.role) {
      if (!ROLES.includes(role)) return fail(res, 422, 'invalid_role', 'Pick a valid role');
      updates.role = role;
    }
    if (status !== undefined && status !== current.status) {
      if (!STATUSES.includes(status)) return fail(res, 422, 'invalid_status', 'Pick a valid status');
      updates.status = status;
    }
    if (typeof password === 'string' && password) {
      if (password.length < MIN_PASSWORD) return fail(res, 422, 'weak_password', `The password must be at least ${MIN_PASSWORD} characters`);
      updates.password = await bcrypt.hash(password, 10);
    }

    const isSelf = String(req.adminId) === String(id);
    if (isSelf && (updates.role || updates.status)) {
      return fail(res, 409, 'self_change', 'You can’t change your own role or status. Ask another super admin.');
    }
    // Your own password goes through /admin/me, which asks for the current one.
    if (isSelf && updates.password) {
      return fail(res, 409, 'self_change', 'Change your own password in Settings.');
    }
    const losesSuperAdmin = current.role === 'super_admin' && current.status === 'active'
      && ((updates.role && updates.role !== 'super_admin') || updates.status === 'suspended');
    if (losesSuperAdmin && (await otherActiveSuperAdmins(id)) === 0) {
      return fail(res, 409, 'last_super_admin', 'This is the only active super admin. Make someone else a super admin first.');
    }

    if (!Object.keys(updates).length) return res.status(200).json({ message: 'no changes', data: current });

    if (updates.password) updates.passwordChangedAt = new Date();
    // A reset also signs them out everywhere, so an old session can't outlive it.
    const admin = await Admin.findByIdAndUpdate(
      id,
      { $set: updates, ...(updates.password ? { $inc: { tokenVersion: 1 } } : {}) },
      { new: true },
    ).select('-password -tokenVersion');

    const changes = {};
    if (updates.role) changes.role = { from: current.role, to: updates.role };
    if (updates.status) changes.status = { from: current.status, to: updates.status };
    if (updates.name !== undefined && updates.name !== (current.name || '')) changes.name = { from: current.name || '', to: updates.name };
    if (updates.phone !== undefined && updates.phone !== (current.phone || '')) changes.phone = { from: current.phone || '', to: updates.phone };
    await writeAudit(req, {
      action: 'admin.update',
      target: { model: 'Admin', id },
      payload: {
        fields: Object.keys(updates).filter((f) => f !== 'passwordChangedAt'),
        ...(updates.password ? { sessionsEnded: true } : {}),
        changes,
        ...(updates.password ? { passwordReset: true } : {}),
        ...(reason ? { reason } : {}),
      },
    });
    return res.status(200).json({ message: 'updated', data: admin });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** DELETE /admin/admins/:id — the audit history of the admin is kept. */
export const deleteAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return fail(res, 400, 'invalid_id', 'invalid id');
    if (String(req.adminId) === String(id)) return fail(res, 409, 'self_change', 'You can’t delete your own account');
    const current = await Admin.findById(id).select('email name role status').lean();
    if (!current) return fail(res, 404, 'not_found', 'admin not found');
    if (current.role === 'super_admin' && current.status === 'active' && (await otherActiveSuperAdmins(id)) === 0) {
      return fail(res, 409, 'last_super_admin', 'This is the only active super admin and can’t be deleted.');
    }
    await Admin.deleteOne({ _id: id });
    await writeAudit(req, {
      action: 'admin.delete',
      target: { model: 'Admin', id },
      payload: { email: current.email, name: current.name || null, role: current.role },
    });
    return res.status(200).json({ message: 'deleted' });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};
