import { presignPut } from '../config/s3Client.js';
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

export { presignListingImages, presignAvatar };
