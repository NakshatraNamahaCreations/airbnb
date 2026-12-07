/**
 * Host tax & payout details: the host's own endpoints and the admin's.
 */
import mongoose from 'mongoose';

import User from '../models/user.model.js';
import hostTaxProfile from '../services/hostTaxProfile.service.js';
import fieldCrypto from '../utils/fieldCrypto.js';
import { writeAudit, writeAuditOrFail } from '../utils/auditLogger.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

const sendError = (res, err) => {
  if (err?.statusCode) {
    return res.status(err.statusCode).json({ code: err.code, message: err.message, field: err.meta?.field });
  }
  return res.status(500).json({ message: 'internal_error' });
};

const loadForProfile = (id) =>
  User.findById(id).select('hostProfile.tax hostProfile.payoutDetails meonKyc.pan.panNumber').lean();

/* -------------------------------------------------------------------------- */
/* host                                                                       */
/* -------------------------------------------------------------------------- */

/** GET /users/me/host-tax-profile */
const getMyTaxProfile = async (req, res) => {
  try {
    const user = await loadForProfile(req.userId);
    if (!user) return res.status(404).json({ message: 'user not found' });
    return res.status(200).json({
      data: hostTaxProfile.toPublic(user.hostProfile, { kycPan: user.meonKyc?.pan?.panNumber }),
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/** PUT /users/me/host-tax-profile — the whole form, every time. */
const saveMyTaxProfile = async (req, res) => {
  try {
    const user = await User.findById(req.userId)
      .select('meonKyc.pan.panNumber +hostProfile.payoutDetails.accountNumberEnc hostProfile.payoutDetails.ifsc hostProfile.payoutDetails.verified')
      .lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const before = user.hostProfile?.payoutDetails;
    const { tax, payoutDetails } = hostTaxProfile.build(req.body || {}, {
      kycPan: user.meonKyc?.pan?.panNumber,
      previousPayout: before?.accountNumberEnc
        ? { accountNumber: fieldCrypto.decrypt(before.accountNumberEnc), ifsc: before.ifsc, verified: before.verified }
        : null,
    });

    const set = {};
    const unset = {};
    for (const [k, v] of Object.entries(tax)) {
      if (v === undefined) unset[`hostProfile.tax.${k}`] = 1;
      else set[`hostProfile.tax.${k}`] = v;
    }
    for (const [k, v] of Object.entries(payoutDetails)) set[`hostProfile.payoutDetails.${k}`] = v;

    await User.updateOne(
      { _id: req.userId },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    );

    const saved = await loadForProfile(req.userId);
    return res.status(200).json({
      message: 'Tax and payout details saved',
      data: hostTaxProfile.toPublic(saved.hostProfile, { kycPan: saved.meonKyc?.pan?.panNumber }),
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/* -------------------------------------------------------------------------- */
/* admin                                                                      */
/* -------------------------------------------------------------------------- */

/** GET /admin/users/:id/host-tax-profile — masked view. */
const adminGetTaxProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const user = await loadForProfile(id);
    if (!user) return res.status(404).json({ message: 'user not found' });
    const data = hostTaxProfile.toPublic(user.hostProfile);
    delete data.prefillPan;
    return res.status(200).json({ data });
  } catch (err) {
    return sendError(res, err);
  }
};

/**
 * POST /admin/users/:id/host-tax-profile/reveal — full PAN and account number,
 * for paying the host or filing tax. Needs a reason; every view is audited.
 */
const adminRevealTaxProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(422).json({ message: 'reason is required' });

    const user = await User.findById(id)
      .select('+hostProfile.tax.panEnc +hostProfile.payoutDetails.accountNumberEnc hostProfile.tax.nameOnPan hostProfile.payoutDetails.holderName hostProfile.payoutDetails.ifsc')
      .lean();
    if (!user) return res.status(404).json({ message: 'user not found' });

    const pan = fieldCrypto.decrypt(user.hostProfile?.tax?.panEnc);
    const accountNumber = fieldCrypto.decrypt(user.hostProfile?.payoutDetails?.accountNumberEnc);

    await writeAuditOrFail(req, {
      action: 'host_tax_profile.reveal',
      target: { model: 'User', id },
      payload: { reason },
    });

    return res.status(200).json({
      data: {
        pan: pan || null,
        nameOnPan: user.hostProfile?.tax?.nameOnPan || null,
        accountNumber: accountNumber || null,
        holderName: user.hostProfile?.payoutDetails?.holderName || null,
        ifsc: user.hostProfile?.payoutDetails?.ifsc || null,
      },
    });
  } catch (err) {
    return sendError(res, err);
  }
};

/** POST /admin/users/:id/payout-account/verify — confirm (or un-confirm) the bank account. */
const adminVerifyPayoutAccount = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const verified = req.body?.verified !== false;
    const note = String(req.body?.note || '').trim();

    const user = await User.findById(id).select('hostProfile.payoutDetails.accountLast4').lean();
    if (!user) return res.status(404).json({ message: 'user not found' });
    if (!user.hostProfile?.payoutDetails?.accountLast4) {
      return res.status(422).json({ message: 'this host has not added a bank account' });
    }

    await User.updateOne({ _id: id }, { $set: { 'hostProfile.payoutDetails.verified': verified } });
    await writeAudit(req, {
      action: verified ? 'payout_account.verify' : 'payout_account.unverify',
      target: { model: 'User', id },
      payload: { accountLast4: user.hostProfile.payoutDetails.accountLast4, note },
    });
    return res.status(200).json({ message: verified ? 'bank account verified' : 'bank account marked unverified', data: { verified } });
  } catch (err) {
    return sendError(res, err);
  }
};

export {
  getMyTaxProfile,
  saveMyTaxProfile,
  adminGetTaxProfile,
  adminRevealTaxProfile,
  adminVerifyPayoutAccount,
};
