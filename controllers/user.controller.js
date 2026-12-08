import User from '../models/user.model.js';
import settingsService from '../services/settings.service.js';
import hostTaxProfile from '../services/hostTaxProfile.service.js';
import { NotFoundError } from '../utils/error.js';
import asynchandler from '../middlewares/asyncHandler.js';
import { recentlyViewed } from './listing.controller.js';
import Listing from '../models/listing.model.js';
import Wishlist from '../models/wishlist.model.js';
import Favorite from '../models/favorite.model.js';
import { PLACEHOLDER_IMAGE } from '../config/stockImages.js';
import { LANGUAGES } from '../constants/enums.js';
import { markUserDeleted, findEmailOwner } from '../services/userStatus.service.js';
import hostAccount from '../services/hostAccount.service.js';
import { publicUrlFor } from '../config/s3Client.js';



const MIN_NAME_LEN = 3;



/**
 * The user as the app needs it: KYC documents and raw identity data stay on
 * the server (the app only needs the verification status), and tax details
 * are reduced to their masked summary.
 */
const withoutPrivateDetails = (user) => {
  const out = { ...user };
  if (out.meonKyc) {
    const { status, completedAt, createdAt, updatedAt, failureReason } = out.meonKyc;
    out.meonKyc = { status, completedAt, createdAt, updatedAt, failureReason };
  }
  if (out.hostProfile) {
    const { tax, payoutDetails, ...rest } = out.hostProfile;
    out.hostProfile = { ...rest, taxProfileComplete: hostTaxProfile.isComplete(out.hostProfile) };
  }
  return out;
};

const getMe = asynchandler(async(req, res) => {
  const { userId } = req;

  const user = await User.findById(userId).lean();

  if (!user) {
    throw new NotFoundError('user doesnt exist');
  }

  return res.json({
    data: withoutPrivateDetails(user),
  });

});


/**
 * POST /users/me/become-host
 * Self-serve host upgrade. Gated on KYC: the user must have completed BOTH
 * Aadhaar and face verification. Idempotent — calling again when already a host
 * just returns the current user. Returns the full user (same shape as getMe) so
 * the client can refresh its cached roles immediately.
 */
const becomeHost = asynchandler(async(req, res) => {
  const { userId } = req;

  const user = await User.findById(userId).lean();
  if (!user) {
    throw new NotFoundError('user doesnt exist');
  }

  // Already a host — no-op, return current state.
  if (user.roles?.includes('host')) {
    return res.status(200).json({ data: withoutPrivateDetails(user) });
  }

  // KYC gate: both Aadhaar and face must be verified.
  if (user.aadhaar !== true || user.face !== true) {
    return res.status(403).json({
      code: 'kyc_required',
      message: 'Complete Aadhaar and face verification before becoming a host.',
    });
  }

  // Plan gate: when the host plan is switched on, it must be active.
  const settings = await settingsService.get();
  if (settings.hostPlan.required) {
    const missing = hostTaxProfile.missing(user.hostProfile);
    if (missing.length > 0) {
      return res.status(403).json({
        code: 'tax_profile_required',
        message: 'Add your tax and payout details before becoming a host.',
        missing,
      });
    }
    const until = user.hostProfile?.subscriptionActiveUntil;
    if (!until || new Date(until) <= new Date()) {
      return res.status(403).json({
        code: 'subscription_required',
        message: 'An active host plan is required to become a host.',
      });
    }
  }

  const updated = await User.findByIdAndUpdate(
    userId,
    { $addToSet: { roles: 'host' } },
    { new: true, lean: true },
  );

  return res.status(200).json({
    message: 'You are now a host',
    data: withoutPrivateDetails(updated),
  });
});




const normalizeData = (data = {}) => {
  const out = {};

  if (data.name !== undefined) {
    const normalized = String(data.name).trim().replace(/\s+/g, ' ');
    const countNoSpaces = normalized.replace(/\s/g, '').length; // ignore spaces in length check
    if (countNoSpaces < MIN_NAME_LEN) {
      const err = new Error('name_too_short');
      err.status = 400; // optional: so your error handler can return 400
      throw err;
    }
    out.name = normalized.toLowerCase();
  }



  if (data.email !== undefined) {
    out.email = String(data.email).trim().toLowerCase();
    // (optional) basic email check
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) {
      throw new Error('invalid_email');
    }
  }

  //   if (data.dateOfBirth !== undefined) {
  //     const d = new Date(data.dateOfBirth);
  //     if (Number.isNaN(d.getTime())) throw new Error('invalid_dateOfBirth');
  //     if (d > new Date()) throw new Error('dob_in_future');
  //     if (d < new Date() - '18y') throw new Error('user mus tbe above 18y');
  //     out.dateOfBirth = d.toISOString(); // or store as Date in schema
  //   }


  const normalizeUtcDate = (dt) =>
    new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));

  if (data.dateOfBirth !== undefined) {
    const d = new Date(data.dateOfBirth);
    if (Number.isNaN(d.getTime())) throw new Error('invalid_dateOfBirth');

    const today = normalizeUtcDate(new Date());
    const dob = normalizeUtcDate(d);
    const cutoff18 = new Date(Date.UTC(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate()));
    const cutoff100 = new Date(Date.UTC(today.getUTCFullYear() - 100, today.getUTCMonth(), today.getUTCDate()));

    if (dob > today) throw new Error('dob_in_future');
    if (dob > cutoff18) throw new Error('must_be_18_or_older');        // age < 18
    if (dob < cutoff100) throw new Error('must_be_100_or_younger');     // age > 100

    out.dateOfBirth = d.toISOString(); // or store as Date
  }

  if (data.language !== undefined) {
    if (!LANGUAGES.includes(data.language)) {
      const err = new Error('invalid_language');
      err.statusCode = 400;
      throw err;
    }
    out.language = data.language;
  }

  return out;

};


const myWishlist = asynchandler(async(req, res) => {
  const { userId } = req;
  const skip = parseInt(req.query.skip) || 0;
  const limit = parseInt(req.query.limit) || 10;

  const user = await User.findById(userId)
    .select('recentlyViewed')
    .populate({
      path: 'recentlyViewed.listing',
      select: 'imageUrls',
      options: { projection: { imageUrls: { $slice: 1 } } },
    })
    .lean();

  if (!user) {
    return res.status(404).json({ message: 'User not found' });
  }

  // Sort by viewedAt descending, take latest 4
  const recentlyViewedImages = (user.recentlyViewed || [])
    .sort((a, b) => new Date(b.viewedAt) - new Date(a.viewedAt))
    .slice(0, 4)
    .map((item) => ({
      listingId: item.listing?._id,
      imageUrl: item.listing?.imageUrls?.[0] || PLACEHOLDER_IMAGE,
      viewedAt: item.viewedAt,
    }));

  const wishlistsWithImages0 = await Listing.aggregate([
    // Sort listings by createdAt descending
    { $sort: { createdAt: -1 } },
    // Group by wishlist
    {
      $group: {
        _id: '$wishlist', // Change to your field name
        name: { $first: '$wishlist' }, // Wishlist name
        imageUrl: { $first: { $arrayElemAt: ['$imageUrls', 0] } }, // First image of latest listing
      },
    },
    // Optionally remove _id if you want
    {
      $project: {
        _id: 0,
        name: 1,
        imageUrl: 1,
      },
    },
  ]);

  const wishlists = await Wishlist.find({ user: userId }).lean();

  // const wishlistsWithImages0 = await Promise.all(wishlists.map(async(wishlist) => {
  //   const latestFavorite = await Favorite.findOne({ wishlistId: wishlist._id })
  //     .sort({ createdAt: -1 })
  //     .populate({ path: 'listingId', select: 'imageUrls' })
  //     .lean();

  //   return {
  //     name: col.name,
  //     imageUrl: latestFavorite?.listingId?.imageUrls?.[0] || null,
  //   };
  // }));


  const wishlistsWithImages1 = await Favorite.aggregate([
    // Join with wishlists to get wishlist name and user
    {
      $lookup: {
        from: 'wishlists',
        localField: 'wishlistId',
        foreignField: '_id',
        as: 'wishlist',
      },
    },
    { $unwind: '$wishlist' },
    // Only wishlists belonging to this user
    { $match: { 'wishlist.user': user._id } },
    // Join with listings to get imageUrls
    {
      $lookup: {
        from: 'listings',
        localField: 'listingId',
        foreignField: '_id',
        as: 'listing',
      },
    },
    { $unwind: '$listing' },
    // Sort so latest favorite is first per wishlist
    { $sort: { 'createdAt': -1 } },
    // Group by wishlist, pick first listing image
    {
      $group: {
        _id: '$wishlist._id',
        name: { $first: '$wishlist.name' },
        imageUrl: { $first: { $arrayElemAt: ['$listing.imageUrls', 0] } },
        favoritedAt: { $first: '$createdAt' },
      },
    },
    // Only return name and imageUrl
    {
      $project: {
        _id: 0,
        name: 1,
        imageUrl: 1,
        favoritedAt: 1,
      },
    },
    { $sort: { favoritedAt: -1 } },
    { $skip: skip },
    { $limit: limit },
  ]);

  const wishlistsWithImages = await Wishlist.aggregate([
    { $match: { user: user._id } },

    {
      $lookup: {
        from: 'favorites',
        localField: '_id',
        foreignField: 'wishlist',
        as: 'favorites',
      },
    },
    { $unwind: { path: '$favorites', preserveNullAndEmptyArrays: true } },

    {
      $lookup: {
        from: 'listings',
        localField: 'favorites.listing',
        foreignField: '_id',
        as: 'listing',
      },
    },
    { $unwind: { path: '$listing', preserveNullAndEmptyArrays: true } },

    { $sort: { 'favorites.createdAt': -1 } },

    {
      $group: {
        _id: '$_id',
        name: { $first: '$name' },
        createdAt: { $first: '$createdAt' },
        imageUrl: { $first: { $arrayElemAt: ['$listing.imageUrls', 0] } },
        favoritedAt: { $first: '$favorites.createdAt' },
      },
    },

    {
      $addFields: {
        sortDate: { $ifNull: ['$favoritedAt', '$createdAt'] },
        isEmpty: { $cond: [{ $eq: ['$favoritedAt', null] }, true, false] },
      },
    },

    // ✅ sort *with* sortDate
    { $sort: { sortDate: -1 } },

    // ✅ only now project away sortDate if you don’t want it in response
    {
      $project: {
        _id: 1,
        name: 1,
        imageUrl: {
          $ifNull: ['$imageUrl', PLACEHOLDER_IMAGE],
        },
        favoritedAt: 1,
        createdAt: 1,
        isEmpty: 1,
      },
    },

    { $skip: skip },
    { $limit: limit },
  ]);







  res.status(200).json({
    message: 'Recently viewed images fetched successfully',
    data: { recentlyViewedImages, wishlistsWithImages },
  });
});




const updateMe = asynchandler(async(req, res) => {
  const { userId } = req;


  // whitelist updatable fields for self-service
  const allowed = ['name', 'email', 'dateOfBirth', 'language'];
  // const $set = {};
  // for (const k of allowed) {
  //   if (req.body[k] !== undefined) $set[k] = req.body[k];
  // }

  const pick = (obj, keys) => keys.reduce((a, k) => (obj[k] !== undefined ? (a[k] = obj[k], a) : a), {});

  const raw = pick(req.body, allowed);
  
  const $set = normalizeData(raw);
  const $unset = {};

  // Profile photo: "" / null removes it; otherwise it must be an image this
  // user uploaded via POST /uploads/me/avatar (their own avatar_ files).
  if (req.body.profileImage !== undefined) {
    const img = req.body.profileImage;
    if (img === null || img === '') {
      $unset.profileImage = 1;
    } else if (typeof img === 'string' && img.startsWith(publicUrlFor(`listings/user/${userId}/avatar_`))) {
      $set.profileImage = img;
    } else {
      return res.status(400).json({ code: 'invalid_profile_image', message: 'invalid_profile_image' });
    }
  }


  if (Object.keys($set).length === 0 && Object.keys($unset).length === 0) {
    return res.status(200).json({ message: 'no_changes' });
  }

  if ($set.email && await findEmailOwner($set.email, userId)) {
    return res.status(409).json({ code: 'email_in_use', message: 'email_in_use' });
  }

  // phone/roles/host status should NOT be editable here
  const updated = await User.findByIdAndUpdate(
    // req.user._id,
    userId,
    { $set, ...(Object.keys($unset).length ? { $unset } : {}) },
    { new: true, runValidators: true, lean: true },
  ).select('name email dateOfBirth phone roles language profileImage hostProfile.status hostProfile.isHost');

  return res.json({ data: updated });
});



const updateUser = asynchandler(async(req, res) => {
  // admin-only middleware before this
  const { userId } = req.params;
  const $set = {};
  // minimal example—expand as needed
  if (req.body.roles) $set.roles = req.body.roles;
  if (req.body.capabilities) $set.capabilities = req.body.capabilities;
  if (req.body.hostProfile?.status) $set['hostProfile.status'] = req.body.hostProfile.status;

  const ops = { $set };
  if (req.body.roles || req.body.capabilities) ops.$inc = { tokenVersion: 1 };

  const user = await User.findByIdAndUpdate(userId, ops, { new: true, runValidators: true, lean: true })
    .select('name email dateOfBirth phone roles hostProfile.status hostProfile.isHost');
  if (!user) return res.sendStatus(404);
  return res.json({ ok: true, user: { id: String(user._id), ...user } });
});

/**
 * DELETE /users/me — the user deletes their own account. Soft delete: the
 * account is marked deleted, every session is revoked, and the phone/email
 * are released so they can be used to register again.
 */
const deleteMe = asynchandler(async(req, res) => {
  // A host can't walk away from guests who are booked or staying: no admin is
  // here to decide about those stays, so deleting waits until they're over.
  if (await hostAccount.hasActiveStays(req.userId)) {
    return res.status(409).json({
      code: 'host_has_active_stays',
      message: 'You have guests booked or staying at your listings. You can delete your account after those stays end, or contact support.',
    });
  }
  const user = await markUserDeleted(req.userId, { by: 'self' });
  if (!user) throw new NotFoundError('User not found');
  await hostAccount.hideListings(req.userId, 'deleted');
  return res.status(200).json({ message: 'account_deleted' });
});

export { getMe, updateMe, myWishlist, updateUser, becomeHost, deleteMe };
