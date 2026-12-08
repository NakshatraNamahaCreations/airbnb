import asyncHandler from '../middlewares/asyncHandler.js';
import listingVisibility from '../services/listingVisibility.service.js';
import FeaturedArea from '../models/featured.model.js';
import Listing from '../models/listing.model.js';
import { PLACEHOLDER_IMAGE } from '../config/stockImages.js';

// Admins manage featured areas in featuredAdmin.controller.js.

const getFeatured =asyncHandler(async(req, res) => {
  const { userId } = req;

  // Switched-off areas are left out; the rest in the order admins set.
  const areas = await FeaturedArea.find({ active: { $ne: false } }).sort({ order: 1, createdAt: 1, _id: 1 }).lean();

  const visible = await listingVisibility.rules();

  const results = await Promise.all(
    areas.map(async(area) => {
      const listings = await Listing.aggregate([
        {
          $geoNear: {
            near: {
              type: 'Point',
              coordinates: [
                parseFloat(area.location.coordinates[0]),
                parseFloat(area.location.coordinates[1]),
              ],
            },
            distanceField: 'distance',
            maxDistance: area.radiusKm * 1000,
            spherical: true,
            query: visible.filter,
          },
        },
        { $limit: 10 },
        { $sort: { createdAt: -1 } },
        {
          $lookup: {
            from: 'favorites', // collection name
            let: { listingId: '$_id' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ['$listing', '$$listingId'] },
                      // { $eq: ["$user", new mongoose.Types.ObjectId(userId)] },
                      { $eq: ['$user', userId] },
                    ],
                  },
                },
              },
            ],
            as: 'favDocs',
          },
        },
        {
          $lookup: {
            from: 'feedbacks', // collection name
            let: { listingId: '$_id' },
            pipeline: [
              { $match: { $expr: { $eq: ['$listing', '$$listingId'] } } },
              {
                $group: {
                  _id: null,
                  avgRating: { $avg: '$rating' },
                  // totalRatings: { $sum: 1 },
                  // totalReviews: {
                  //   $sum: {
                  //     $cond: [
                  //       { $and: [{ $ifNull: ['$reviewText', false] }, { $ne: ['$reviewText', ''] }] },
                  //       1,
                  //       0,
                  //     ],
                  //   },
                },
              },
            ],
            as: 'feedbackStats',
          },
        },
        {
          $addFields: {
            isFavorited: { $gt: [{ $size: '$favDocs' }, 0] },
              imageUrl: {
                $cond: {
                  if: { $gt: [{ $size: '$imageUrls' }, 0] },
                  then: { $arrayElemAt: ['$imageUrls', 0] },
                  else: PLACEHOLDER_IMAGE
                }
              },
            avgRating: { $ifNull: [{ $arrayElemAt: ['$feedbackStats.avgRating', 0] }, 0] },
            // totalRatings: { $ifNull: [{ $arrayElemAt: ['$feedbackStats.totalRatings', 0] }, 0] },
            // totalReviews: { $ifNull: [{ $arrayElemAt: ['$feedbackStats.totalReviews', 0] }, 0] },
          },
        },
        {
          $project: {
            _id: 1,
            title: 1,
            location: 1,
            imageUrl: 1,
            isFavorited: 1,
            pricePerNight: 1,
            avgRating: 1,
            // totalRatings: 1,
            // totalReviews: 1,
          },
        },
      ]);

      return {
        name: area.name,
        // The area's cover image, if one was uploaded (the app doesn't show it yet).
        imageUrl: area.imageUrl || null,
        enrichedListings: listings,
      };
    }),
  );

  res.status(200).json({
    message: 'Featured fetched successfully',
    // An area with no live listings would be an empty row on the home screen.
    data: results.filter((r) => r.enrichedListings.length > 0),
  });
});


const getFeaturedById = asyncHandler(async(req, res) => {
  const featured = await FeaturedArea.findById(req.params.id);

  res.status(200).json({
    message: 'Featured fetched successfully',
    data: featured,
  });
});

export { getFeatured, getFeaturedById };
