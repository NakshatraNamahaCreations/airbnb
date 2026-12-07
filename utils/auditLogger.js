import AuditLog from '../models/auditLog.model.js';

/**
 * Write an audit entry. Never throws — audit failure must not break the action.
 *
 * @param {Object} req - express req (used to pull admin + ip/UA)
 * @param {Object} entry - { action, target: { model, id }, payload? }
 */
const writeAudit = async (req, { action, target, payload = {} }) => {
  try {
    if (!req.adminId) return; // only admin actions are audited
    await AuditLog.create({
      actorAdminId: req.adminId,
      actorEmail: req.admin?.email,
      action,
      target,
      payload,
      ip: req.ip,
      userAgent: req.get('user-agent') || '',
    });
  } catch (err) {
    console.error('audit write failed:', err?.message);
  }
};

/**
 * Write an audit entry that must exist before sensitive data is handed out
 * (full PANs, bank account numbers). Throws if it can't be written, so the
 * caller refuses rather than releasing data unrecorded.
 */
const writeAuditOrFail = async (req, { action, target, payload = {} }) => {
  if (!req.adminId) throw new Error('only admins can be audited');
  await AuditLog.create({
    actorAdminId: req.adminId,
    actorEmail: req.admin?.email,
    action,
    target,
    payload,
    ip: req.ip,
    userAgent: req.get('user-agent') || '',
  });
};

export { writeAudit, writeAuditOrFail };
