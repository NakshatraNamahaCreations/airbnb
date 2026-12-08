import asyncHandler from '../middlewares/asyncHandler.js';
import settingsService from '../services/settings.service.js';
import refundPolicy from '../services/refundPolicy.service.js';
import pricingService from '../services/pricing.service.js';
import listingVisibility from '../services/listingVisibility.service.js';
import availability from '../services/availability.service.js';
import { AuthError, NotFoundError } from '../utils/error.js';
import { apiLogger } from '../utils/logger.js';
import Listing from '../models/listing.model.js';
import Wishlist from '../models/wishlist.model.js';
import User from '../models/user.model.js';
import mongoose from 'mongoose';
import Booking from '../models/booking.model.js';
import Favorite from '../models/favorite.model.js';
import Feedback from '../models/feedback.model.js';
import dayjs from 'dayjs';
import { parsePagination, buildPaginationMeta, escapeRegex } from '../utils/pagination.js';
import { writeAudit } from '../utils/auditLogger.js';
import { publicListing, hidePrivateFields, clampRadius, MAX_GEO_RESULTS } from '../utils/publicListing.js';
import { publicUrlFor } from '../config/s3Client.js';





const registerListing = asyncHandler(async(req, res) => {
  const { adminId } = req;
  const {
    hostId,
    title,
    description,
    imageUrls = [],
    address,
    city,
    state,
    pincode,
    pricePerNight,
    currency = 'INR',
    bedrooms,
    maxGuests,
    maxInfants = 0,
    maxPets = 0,
    amenities = [],
    location = {},
    houseRules = [],
    safetyAndProperty = [],
    status = 'active',
  } = req.body;

  if (!hostId || !mongoose.Types.ObjectId.isValid(hostId)) {
    return res.status(422).json({ message: 'hostId (User _id) is required' });
  }

  if (!maxGuests || Number(maxGuests) < 1) {
    return res.status(422).json({ message: 'maxGuests must be at least 1' });
  }

  const host = await User.findById(hostId).select('roles status hostProfile.subscriptionActiveUntil').lean();
  if (!host) return res.status(404).json({ message: 'host user not found' });
  if (host.status !== 'active') return res.status(400).json({ message: 'host user is not active' });
  if (!host.roles?.includes('host')) {
    return res.status(400).json({ message: 'user is not a host. Upgrade via /admin/users/:id/upgrade-to-host first.' });
  }

  const newListing = new Listing({
    hostId,
    createdByAdminId: adminId,
    title,
    description,
    imageUrls,
    address,
    city,
    state,
    pincode,
    pricePerNight,
    currency,
    bedrooms,
    maxGuests,
    maxInfants,
    maxPets,
    amenities,
    location,
    houseRules,
    safetyAndProperty,
    status,
    hostSubActiveUntil: host.hostProfile?.subscriptionActiveUntil,
  });

  await newListing.save();

  await writeAudit(req, {
    action: 'listing.create',
    target: { model: 'Listing', id: newListing._id },
    payload: { title, hostId: String(hostId), status },
  });

  res.status(201).json({ message: 'Listing created successfully', listing: newListing });
});

const getMyListings = asyncHandler(async(req, res) => {
  const { userId } = req;

  const listings = await Listing.find({ hostId: userId }).lean();

  // The commission each listing is charged at today, so hosts can see their cut.
  const [settings, host] = await Promise.all([
    settingsService.get(),
    User.findById(userId).select('hostProfile.commissionPct').lean(),
  ]);
  for (const l of listings) {
    l.effectiveCommissionPct = pricingService.resolveCommissionPct({ listing: l, host, settings });
  }


  res.status(200).json({
    message: 'host listings',
    data: {
      count: listings.length,
      listings,
    },
  });

});

/**
 * POST /listings/me  (authenticate + authorizeRoles('host'))
 * Self-serve listing creation by a host. The listing is owned by the caller and
 * always starts in `pending_review` — admins approve before it goes live.
 */
/**
 * Checks the host-supplied property-proof key and registration number.
 * The key must be one this host uploaded (under their own private folder),
 * so a host can't point their listing at someone else's document.
 * Returns an error message, or null when valid.
 */
const MAX_LISTING_IMAGES = 30;

/**
 * Photos a host may put on their listing: ones they uploaded (their own
 * folder, as POST /uploads/me/presign returns them), or ones the listing
 * already has (e.g. uploaded by an admin). Never someone else's photos or an
 * outside link. Returns an error message, or null when valid.
 */
const checkHostImages = (imageUrls, userId, existing = []) => {
  if (imageUrls === undefined) return null;
  if (!Array.isArray(imageUrls)) return 'imageUrls must be a list';
  if (imageUrls.length > MAX_LISTING_IMAGES) return `At most ${MAX_LISTING_IMAGES} photos`;
  const ownPrefix = publicUrlFor(`listings/user/${userId}/`);
  const kept = new Set(existing.map(String));
  const bad = imageUrls.find((u) => typeof u !== 'string' || !(u.startsWith(ownPrefix) || kept.has(u)));
  return bad === undefined ? null : 'imageUrls must be photos you uploaded';
};

const checkHostDocuments = (body, userId) => {
  const key = body.propertyProofKey;
  if (key !== undefined && key !== null && key !== '') {
    const prefix = `host-docs/${userId}/property-proof_`;
    if (typeof key !== 'string' || !key.startsWith(prefix) || key.includes('..')) {
      return 'propertyProofKey is not a document you uploaded';
    }
  }
  const reg = body.registrationNumber;
  if (reg !== undefined && reg !== null && (typeof reg !== 'string' || reg.length > 60)) {
    return 'registrationNumber must be text of at most 60 characters';
  }
  return null;
};

const createMyListing = asyncHandler(async(req, res) => {
  const { userId } = req;
  const {
    title,
    description,
    imageUrls = [],
    address,
    city,
    state,
    pincode,
    pricePerNight,
    currency = 'INR',
    bedrooms,
    maxGuests,
    maxInfants = 0,
    maxPets = 0,
    amenities = [],
    location = {},
    houseRules = [],
    safetyAndProperty = [],
    cancellationPolicy = 'moderate',
    propertyProofKey,
    registrationNumber,
  } = req.body;

  const docError = checkHostDocuments(req.body, userId) || checkHostImages(imageUrls, userId);
  if (docError) return res.status(422).json({ message: docError });

  // Basic required-field validation (Mongoose enums enforce state/amenities).
  if (!title || !address || !city || !state || !pincode) {
    return res.status(422).json({ message: 'title, address, city, state and pincode are required' });
  }
  if (pricePerNight === undefined || Number(pricePerNight) < 0) {
    return res.status(422).json({ message: 'pricePerNight must be 0 or more' });
  }
  if (!bedrooms || Number(bedrooms) < 1) {
    return res.status(422).json({ message: 'bedrooms must be at least 1' });
  }
  if (!maxGuests || Number(maxGuests) < 1) {
    return res.status(422).json({ message: 'maxGuests must be at least 1' });
  }
  const coords = location?.coordinates;
  if (!Array.isArray(coords) || coords.length !== 2) {
    return res.status(422).json({ message: 'location.coordinates [lng, lat] is required' });
  }

  const newListing = new Listing({
    hostId: userId,
    title,
    description,
    imageUrls,
    address,
    city,
    state,
    pincode,
    pricePerNight,
    currency,
    bedrooms,
    maxGuests,
    maxInfants,
    maxPets,
    amenities,
    location: { type: 'Point', coordinates: coords },
    houseRules,
    safetyAndProperty,
    cancellationPolicy,
    propertyProofKey: propertyProofKey || undefined,
    registrationNumber: registrationNumber ? registrationNumber.trim() : undefined,
    // Hosts cannot self-publish; admin moderation is required.
    status: 'pending_review',
    hostSubActiveUntil: req.user?.hostProfile?.subscriptionActiveUntil,
  });

  await newListing.save();

  res.status(201).json({ message: 'Listing submitted for review', listing: newListing });
});

// Fields a host may edit on their own listing (status is intentionally excluded —
// hosts cannot self-publish; an edit re-enters the review queue below).
const HOST_EDITABLE_FIELDS = [
  'title',
  'description',
  'imageUrls',
  'address',
  'city',
  'state',
  'pincode',
  'amenities',
  'location',
  'pricePerNight',
  'currency',
  'bedrooms',
  'maxGuests',
  'maxInfants',
  'maxPets',
  'houseRules',
  'safetyAndProperty',
  'cancellationPolicy',
  'propertyProofKey',
  'registrationNumber',
];

/**
 * PATCH /listings/me/:id  (authenticate + authorizeRoles('host'))
 * Update one of the caller's own listings. Editing a live/approved listing sends
 * it back to `pending_review`.
 */
const updateMyListing = asyncHandler(async(req, res) => {
  const { userId } = req;
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new NotFoundError('Invalid ID');
  }

  const listing = await Listing.findById(id).select('hostId status imageUrls').lean();
  if (!listing) {
    return res.status(404).json({ message: 'Listing not found' });
  }
  if (String(listing.hostId) !== String(userId)) {
    return res.status(403).json({ code: 'forbidden', message: 'You do not own this listing' });
  }

  const docError = checkHostDocuments(req.body, userId)
    || checkHostImages(req.body.imageUrls, userId, listing.imageUrls || []);
  if (docError) return res.status(422).json({ message: docError });

  const updateData = {};
  for (const key of HOST_EDITABLE_FIELDS) {
    if (req.body[key] !== undefined) updateData[key] = req.body[key];
  }

  // A material edit to an already-live listing requires re-moderation.
  if (['active', 'approved'].includes(listing.status)) {
    updateData.status = 'pending_review';
  }

  const updated = await Listing.findByIdAndUpdate(
    id,
    { $set: updateData },
    { new: true, runValidators: true },
  );

  res.status(200).json({ message: 'Listing updated', data: updated });
});

/**
 * A listing with bookings can't be deleted: they would lose their listing in
 * every history and report. Only checkouts that were never paid don't count.
 * Returns the 409 response to send, or null when deleting is fine.
 */
const refuseIfBooked = async (listingId, res, { forAdmin = false } = {}) => {
  const booked = await Booking.exists({ listingId, status: { $nin: ['expired', 'failed'] } });
  if (!booked) return null;
  return res.status(409).json({
    code: 'listing_has_bookings',
    message: forAdmin
      ? 'This listing has bookings, so it can\'t be deleted. Pause it instead.'
      : 'This listing has bookings, so it can\'t be deleted. You can pause it instead.',
  });
};

/**
 * DELETE /listings/me/:id  (authenticate + authorizeRoles('host'))
 * Delete one of the caller's own listings (not one with bookings).
 */
const deleteMyListing = asyncHandler(async(req, res) => {
  const { userId } = req;
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new NotFoundError('Invalid ID');
  }

  const listing = await Listing.findById(id).select('hostId').lean();
  if (!listing) {
    return res.status(404).json({ message: 'Listing not found' });
  }
  if (String(listing.hostId) !== String(userId)) {
    return res.status(403).json({ code: 'forbidden', message: 'You do not own this listing' });
  }
  if (await refuseIfBooked(listing._id, res)) return;

  await Listing.findByIdAndDelete(id);

  res.status(200).json({ message: 'Listing deleted' });
});

const getAllListings = asyncHandler(async(req, res) => {
  const { page, limit, skip, sort, q } = parsePagination(req.query);
  // Guests only ever see listings that are live (admins list every status
  // through /admin/listings).
  const visible = await listingVisibility.rules();
  const filter = { ...visible.filter };
  if (q) filter.$or = [
    { title:   { $regex: escapeRegex(q), $options: 'i' } },
    { city:    { $regex: escapeRegex(q), $options: 'i' } },
    { address: { $regex: escapeRegex(q), $options: 'i' } },
  ];

  const [listings, total] = await Promise.all([
    Listing.find(filter).sort(sort).skip(skip).limit(limit).lean(),
    Listing.countDocuments(filter),
  ]);

  res.status(200).json({
    message: 'host listings',
    data: { count: listings.length, listings: listings.map(publicListing) },
    pagination: buildPaginationMeta(total, page, limit),
  });
});

// if (searchQuery && searchQuery.trim() !== '') {
//   const searchQueryTrimmed = searchQuery.trim();
//   // Example: add basic title/address regex search later if needed
//   filter.$or = [
//     { title: { $regex: searchQueryTrimmed, $options: 'i' } },
//     { address: { $regex: searchQueryTrimmed, $options: 'i' } },
//   ];
// }

// if (state) {
//   filter.state = state;
// }

const searchListings = asyncHandler(async(req, res) => {
  const { userId } = req;
  const { searchQuery, checkInDate, checkOutDate, location, guests } = req.body;
  const { latitude, longitude } = location || {};
  const radius = clampRadius(location?.radius, 3000);


  const visible = await listingVisibility.rules();
  let filter = { ...visible.filter };

  // If dates provided, exclude listings already booked for any of those nights.
  // Only confirmed bookings hold dates; cancelled, expired and unpaid ones don't.
  if (checkInDate && checkOutDate) {
    const start = new Date(checkInDate);
    const end = new Date(checkOutDate);

    const blocked = await Booking.find({
      status: { $in: availability.HOLDING_STATUSES },
      checkInDate: { $lt: end },
      checkOutDate: { $gt: start },
    }).distinct('listingId');

    if (blocked.length > 0) {
      filter._id = { $nin: blocked };
    }
  }

  // Plain numbers only: an object here would become a database operator.
  const count = (v) => Math.max(0, Math.min(50, Math.floor(Number(v)) || 0));
  const adults = count(guests?.adults);
  const children = count(guests?.children);
  const infants = count(guests?.infants);
  const pets = count(guests?.pets);
  const totalGuests = adults + children;

  // adults + children share the maxGuests cap; infants and pets have their own caps
  if (totalGuests > 0) filter.maxGuests = { $gte: totalGuests };
  if (infants > 0) filter.maxInfants = { $gte: infants };
  if (pets > 0) filter.maxPets = { $gte: pets };


  const pipeline = [{
    $geoNear: {
      near: {
        type: 'Point',
        coordinates: [parseFloat(longitude), parseFloat(latitude)],
      },
      distanceField: 'distance',
      maxDistance: radius, // in meters, capped
      spherical: true,
      query: filter, // apply your filter conditions here
    },
  }, { $limit: MAX_GEO_RESULTS }, {
    $lookup: {
      from: 'favorites',
      let: { listingId: '$_id' },       // pass current listingId
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ['$listing', '$$listingId'] },
                { $eq: ['$user', new mongoose.Types.ObjectId(userId)] },
              ],
            },
          },
        },
      ],
      as: 'favorites',
    },
  }, {
    $addFields: {
      isFavorited: { $gt: [{ $size: '$favorites' }, 0] }, // true if any favorite exists
    },
  },
  {
    $project: {
      maxGuests: 1,
      maxInfants: 1,
      maxPets: 1,
      title: 1,
      // state: 1,
      address: 1,
      pricePerNight: 1,
      rating: 1,
      location: 1,
      imageUrls: { $arrayElemAt: ['$imageUrls', 0] },
      distance: 1,
      isFavorited: 1,
    },
  }];

  const listings = await Listing.aggregate(pipeline);



  res.status(200).json({
    message: 'searchListings',
    count: listings.length,
    data: listings,
  });
});

const getListing = asyncHandler(async(req, res) => {
  const { userId } = req;
  const { id } = req.params;
  const { checkInDate, checkOutDate } = req.query;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new NotFoundError('Invalid ID');
  }

  // The host's name only. A guest gets the host's phone once their booking is
  // confirmed (GET /bookings/history), never from the public listing page.
  const fullListing = await Listing.findById(id)
    .populate('hostId', 'name')
    .lean();

  if (!fullListing) {
    throw new NotFoundError('listing doesnt exist');
  }

  // A listing that isn't live is visible only to its own host, and to guests
  // who have booked it (they still need its details and address).
  const isOwner = String(fullListing.hostId?._id || fullListing.hostId) === String(userId);
  const visible = await listingVisibility.rules();
  // Internal fields only for the listing's own host.
  const listing = isOwner ? fullListing : publicListing(fullListing);
  if (!visible.isPublic(fullListing) && !isOwner) {
    const hasBooking = await Booking.countDocuments({
      listingId: listing._id,
      guestId: userId,
      status: { $in: ['confirmed', 'accepted', 'completed', 'cancelled', 'cancelled_by_admin', 'no_show'] },
      confirmedAt: { $exists: true }, // a stay that was actually theirs
    });
    if (!hasBooking) throw new NotFoundError('listing doesnt exist');
  }

  const user = await User.findByIdAndUpdate(userId, {
    $pull: { recentlyViewed: { listing: id } },
  });

  // Add the listing back to the recentlyViewed array with the current date
  await User.findByIdAndUpdate(userId, {
    $push: { recentlyViewed: { listing: id, viewedAt: new Date() } },  // Add with timestamp
  });

  // Optional: Limit the array size to 10 (or any max limit you want)
  const maxRecentlyViewed = 10;
  if (user.recentlyViewed.length > maxRecentlyViewed) {
    user.recentlyViewed.pop();  // Remove the oldest listing (at the end of the array)
    await user.save();
  }

  // const feedbackStats = await Feedback.aggregate([
  //   { $match: { listing: new mongoose.Types.ObjectId(id) } },

  //   {
  //     $group: {
  //       _id: "$listing",
  //       avgRating: { $avg: "$rating" },              // average rating
  //       totalRatings: { $sum: 1 },                   // count all feedbacks
  //       totalReviews: {
  //         $sum: {
  //           $cond: [
  //             { $and: [ { $ifNull: ["$reviewText", false] }, { $ne: ["$reviewText", ""] } ] },
  //             1,
  //             0
  //           ]
  //         }
  //       }
  //     }
  //   }
  // ]);

  // // Get reviews separately (only those with reviewText)
  // const reviews = await Feedback.find({
  //   listing: id,
  //   reviewText: { $exists: true, $ne: "" }
  // })
  //   .populate("user", "name avatar") // optional
  //   .lean();

  // console.log(`feedbacks: `, feedbackStats);


  // Optional availability check for single-unit listings
  let availability = undefined;
  if (checkInDate && checkOutDate) {
    const start = new Date(checkInDate);
    const end = new Date(checkOutDate);
    // Only 'accepted' bookings block dates
    const overlapCount = await Booking.countDocuments({
      listingId: id,
      status: { $in: ['confirmed', 'pending_payment', 'accepted'] },
      checkInDate: { $lt: end },
      checkOutDate: { $gt: start },
    });

    availability = overlapCount === 0;
  }

  // Fetch blocked bookings for the next 3 months starting today
  const today = new Date();
  const threeMonthsLater = new Date();
  threeMonthsLater.setMonth(today.getMonth() + 3);

  // Find accepted bookings for this listing in the next 3 months
  const blockedBookings = await Booking.find({
    listingId: id,
    status: { $in: ['confirmed', 'pending_payment', 'accepted'] },
    checkInDate: { $lt: threeMonthsLater },
    checkOutDate: { $gte: today },
  }).lean();

  // console.log('blockedBookings: ', blockedBookings);

  // Map to array of blocked date ranges
  const blockedDates = blockedBookings.map((item) => ({
    checkInDate: item.checkInDate,
    checkOutDate: item.checkOutDate,
    status: item.status, // always 'accepted'
  }));


  const favorite = await Favorite.find({
    listing: id,
    user: userId,
  }).lean();


  const isFavorited = (favorite.length > 0) ? true : false;

  // ✅ Feedback aggregation
  const stats = await Feedback.aggregate([
    { $match: { listing: new mongoose.Types.ObjectId(id) } },
    {
      $group: {
        _id: '$listing',
        avgRating: { $avg: '$rating' },
        totalReviews: {
          $sum: {
            $cond: [
              { $and: [{ $ifNull: ['$reviewText', false] }, { $ne: ['$reviewText', ''] }] },
              1,
              0,
            ],
          },
        },
        totalRatings: { $sum: 1 },
      },
    },
  ]);

  const feedbackSummary =
    stats[0] || { avgRating: 0, totalRatings: 0, totalReviews: 0 };

  // ✅ Top 10 reviews by rating (then newest among ties)
  const topReviews = await Feedback.find({
    listing: id,
    reviewText: { $exists: true, $ne: '' },
  })
    .sort({ rating: -1, createdAt: -1 })
    .limit(5)
    .populate('user', 'name createdAt') // optional
    .lean();

  // console.log('topReviews: ', topReviews);


  res.status(200).json({
    message: 'Listing fetched successfully',
    data: {
      listing,
      isFavorited,
      availability,
      blockedDates,
      feedbackSummary, // { avgRating, totalRatings, totalReviews }
      topReviews,
      // This listing's cancellation policy as it applies to a booking made now.
      cancellationTerms: refundPolicy.termsFor(fullListing.cancellationPolicy, await settingsService.get()),
    },
  });
});

const recentlyViewed = asyncHandler(async(req, res) => {
  const { userId } = req;

  // const user = await User.findById(userId).lean();
  const user = await User.findById(userId)
    .populate('recentlyViewed.listing') // populate listing docs
    .lean();



  // // populate recentviewed with listing
  // user.recentlyViewed = await Promise.all(
  //   user.recentlyViewed.map(async(item) => {
  //     const listing = await Listing.findById(item.listing).lean();
  //     return { ...item, listing };
  //   }),
  // );

  if (user && user.recentlyViewed) {
    // Drop listings that were deleted or are no longer live.
    const visible = await listingVisibility.rules();
    user.recentlyViewed = user.recentlyViewed
      .filter((item) => visible.isPublic(item.listing))
      .map((item) => ({ ...item, listing: publicListing(item.listing) }));
    // Sort the recentlyViewed array by viewedAt (latest viewed first)
    user.recentlyViewed.sort((a, b) => new Date(b.viewedAt) - new Date(a.viewedAt));
  }

  res.status(200).json({
    message: 'Recently viewed',
    count: user.recentlyViewed.length,
    data: user.recentlyViewed,
  });
});



// Get all listings near a user (or a given location)
const getNearbyListings = asyncHandler(async(req, res) => {
  const { latitude, longitude } = req.query;
  const radius = clampRadius(req.query.radius, 10 * 1000); // metres, capped
  const visible = await listingVisibility.rules();

  const nearbyListings = await Listing.aggregate([
    {
      $geoNear: {
        near: {
          type: 'Point',
          coordinates: [parseFloat(longitude), parseFloat(latitude)], // Search from these coordinates
        },
        distanceField: 'distance', // Field to store the calculated distance
        maxDistance: radius,
        spherical: true, // Use spherical geometry for accurate distance calculation
        query: visible.filter,
      },
    },
    { $limit: MAX_GEO_RESULTS },
    { $project: hidePrivateFields },
  ]);

  res.status(200).json(nearbyListings);

});

const updateListing = asyncHandler(async(req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new NotFoundError('Invalid ID');
  }

  const allowedUpdates = [
    'title',
    'description',
    'imageUrls',
    'address',
    'city',
    'state',
    'pincode',
    'amenities',
    'location',
    'pricePerNight',
    'currency',
    'bedrooms',
    'maxGuests',
    'maxInfants',
    'maxPets',
    'houseRules',
    'safetyAndProperty',
    'status',
  ];

  const updateData = {};
  for (const key of allowedUpdates) {
    if (req.body[key] !== undefined) {
      updateData[key] = req.body[key];
    }
  }


  const before = await Listing.findById(id).select('status pricePerNight').lean();
  if (!before) {
    return res.status(404).json({ message: 'Listing not found' });
  }

  const updated = await Listing.findByIdAndUpdate(
    id,
    { $set: updateData },
    { new: true, runValidators: true },
  );

  if (!updated) {
    return res.status(404).json({ message: 'Listing not found' });
  }

  // Which fields were sent, plus before → after for the two that matter most.
  const changes = {};
  if (updateData.status !== undefined && updateData.status !== before.status) {
    changes.status = { from: before.status, to: updated.status };
  }
  if (updateData.pricePerNight !== undefined && Number(updateData.pricePerNight) !== Number(before.pricePerNight)) {
    changes.pricePerNight = { from: before.pricePerNight, to: updated.pricePerNight };
  }
  await writeAudit(req, {
    action: 'listing.update',
    target: { model: 'Listing', id },
    payload: { fields: Object.keys(updateData), changes },
  });

  res.status(200).json({
    message: 'Listing updated successfully',
    data: updated,
  });

});

const deleteListing = asyncHandler(async(req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new NotFoundError('Invalid ID');
  }

  if (!(await Listing.exists({ _id: id }))) {
    return res.status(404).json({ message: 'Listing not found' });
  }
  if (await refuseIfBooked(id, res, { forAdmin: true })) return;

  const deletedListing = await Listing.findByIdAndDelete(id).lean();
  if (!deletedListing) {
    return res.status(404).json({ message: 'Listing not found' });
  }

  await writeAudit(req, {
    action: 'listing.delete',
    target: { model: 'Listing', id },
    payload: {
      title: deletedListing.title,
      city: deletedListing.city || null,
      hostId: deletedListing.hostId ? String(deletedListing.hostId) : null,
      status: deletedListing.status,
    },
  });

  res.status(200).json({
    message: 'Listing deleted successfully',
    data: deletedListing,
  });
});

export { registerListing, getMyListings, createMyListing, updateMyListing, deleteMyListing, getAllListings, getListing, recentlyViewed, getNearbyListings, updateListing, deleteListing, searchListings };
