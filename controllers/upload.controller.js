import mongoose from 'mongoose';
import { presignPut, presignGet } from '../config/s3Client.js';
import Listing from '../models/listing.model.js';
import { writeAudit } from '../utils/auditLogger.js';
import asyncHandler from '../middlewares/asyncHandler.js';

const slug = (s = '') => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');

const presignListingImages = asyncHandler(async(req, res) => {
  const ownerId = req.adminId || req.userId;
  const ownerKind = req.adminId ? 'admin' : 'user';
  const { filesMeta = [] } = req.body || {};

  if (!Array.isArray(filesMeta) || filesMeta.length === 0) {
    return res.status(400).json({ ok: false, message: 'filesMeta required' });
  }

  const now = Date.now();
  const results = await Promise.all(
    filesMeta.map((f, i) =>
      presignPut({
        key: `listings/${ownerKind}/${ownerId}/${now}_${i}_${slug(f.fileName)}`,
        contentType: f.contentType || 'application/octet-stream',
      }),
    ),
  );

  return res.status(200).json({ ok: true, uploads: results });
});

/**
 * POST /uploads/me/avatar — presigned PUT for the signed-in user's profile
 * photo. Keyed by the token's user id, so a user can only upload into their
 * own folder (PATCH /users/me only accepts their own avatar_ URLs). Stored
 * beside the user's listing images, whose prefix is already publicly readable.
 */
const AVATAR_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

const presignAvatar = asyncHandler(async(req, res) => {
  const contentType = req.body?.contentType || 'image/jpeg';
  const ext = AVATAR_TYPES[contentType];
  if (!ext) {
    return res.status(400).json({ ok: false, message: 'unsupported_image_type' });
  }
  const upload = await presignPut({
    key: `listings/user/${req.userId}/avatar_${Date.now()}.${ext}`,
    contentType,
  });
  return res.status(200).json({ ok: true, upload });
});

/**
 * POST /uploads/me/property-proof — presigned PUT for a property document
 * (ownership papers or the owner's NOC). Stored under host-docs/, which is
 * not public: admins open it through a short-lived link.
 */
const PROOF_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };

const presignPropertyProof = asyncHandler(async(req, res) => {
  const contentType = req.body?.contentType || 'application/pdf';
  const ext = PROOF_TYPES[contentType];
  if (!ext) {
    return res.status(400).json({ ok: false, message: 'unsupported_document_type' });
  }
  const upload = await presignPut({
    key: `host-docs/${req.userId}/property-proof_${Date.now()}.${ext}`,
    contentType,
  });
  // Only the key is returned for saving on the listing; there is no public URL.
  return res.status(200).json({ ok: true, upload: { key: upload.key, url: upload.url } });
});

/** GET /admin/listings/:id/property-proof — a 5-minute link to view it. Audited. */
const presignPropertyProofView = asyncHandler(async(req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ message: 'invalid id' });
  const listing = await Listing.findById(id).select('propertyProofKey').lean();
  if (!listing) return res.status(404).json({ message: 'listing not found' });
  if (!listing.propertyProofKey) return res.status(404).json({ message: 'no property proof uploaded' });

  const url = await presignGet({ key: listing.propertyProofKey, expiresIn: 5 * 60 });
  await writeAudit(req, { action: 'listing.view_property_proof', target: { model: 'Listing', id } });
  return res.status(200).json({ data: { url, expiresInSeconds: 300 } });
});

export { presignListingImages, presignAvatar, presignPropertyProof, presignPropertyProofView };
