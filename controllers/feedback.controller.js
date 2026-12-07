import mongoose from 'mongoose';
import Feedback from '../models/feedback.model.js';
import Listing from '../models/listing.model.js';
import Booking from '../models/booking.model.js';

// Add or update feedback (rating + review)
/**
 * Who may review a listing:
 *   - a guest whose stay there is over (a completed booking, or a confirmed
 *     one whose check-out day has arrived)
 *   - never the listing's own host
 * Ratings are whole numbers from 1 to 5; the written review is optional.
 *
 * POST creates or replaces the guest's review; PUT changes it (only the
 * fields sent). Both check the same rules.
 */
const STAY_DONE = ['completed', 'confirmed', 'accepted'];
const MAX_TEXT = 1000;

const reject = (res, status, code, message) => res.status(status).json({ code, message });

const saveReview = async (req, res, { partial }) => {
  try {
    const { listingId } = req.params;
    const { userId } = req;
    if (!mongoose.Types.ObjectId.isValid(listingId)) return reject(res, 400, 'invalid_listing', 'Invalid listing');

    const body = req.body || {};
    const update = {};

    if (body.rating !== undefined || !partial) {
      const rating = Number(body.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return reject(res, 422, 'invalid_rating', 'Rating must be a whole number from 1 to 5');
      }
      update.rating = rating;
    }
    if (body.reviewText !== undefined || !partial) {
      const text = typeof body.reviewText === 'string' ? body.reviewText.trim() : '';
      if (text.length > MAX_TEXT) return reject(res, 422, 'review_too_long', `Review must be at most ${MAX_TEXT} characters`);
      update.reviewText = text;
    }
    if (Object.keys(update).length === 0) return reject(res, 422, 'nothing_to_update', 'Send a rating or a review');

    const listing = await Listing.findById(listingId).select('hostId').lean();
    if (!listing) return reject(res, 404, 'listing_not_found', 'Listing not found');

    if (String(listing.hostId) === String(userId)) {
      return reject(res, 403, 'own_listing', 'Hosts cannot review their own listing');
    }

    const stayed = await Booking.exists({
      guestId: userId,
      listingId,
      $or: [
        { status: 'completed' },
        { status: { $in: STAY_DONE }, checkOutDate: { $lte: new Date() } },
      ],
    });
    if (!stayed) {
      return reject(res, 403, 'review_requires_stay', 'You can review a place only after your stay there');
    }

    // A PUT that changes only the text of a review that doesn't exist yet
    // would create one without a rating.
    if (partial && update.rating === undefined && !(await Feedback.exists({ user: userId, listing: listingId }))) {
      return reject(res, 422, 'invalid_rating', 'Rating must be a whole number from 1 to 5');
    }

    const review = await Feedback.findOneAndUpdate(
      { user: userId, listing: listingId },
      { $set: update },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );

    return res.status(partial ? 200 : 201).json({ message: 'Feedback added/updated successfully', data: review });
  } catch (err) {
    return res.status(500).json({ code: 'internal_error', message: err.message });
  }
};

const addFeedback = (req, res) => saveReview(req, res, { partial: false });

const getFeedbacks = async(req, res) => {
  try {
    const { listingId } = req.params;

    const feedbacks = await Feedback.find({ listing: listingId })
      .populate('user', 'name')
      .sort({ createdAt: -1 });

    res.status(200).json({
      message: 'Feedback fetched successfully',
      count: feedbacks.length,
      data: feedbacks,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// Get average rating of a listing
const getListingAverageRating = async(req, res) => {
  try {
    const { listingId } = req.params;

    const result = await Feedback.aggregate([
      { $match: { listing: new mongoose.Types.ObjectId(listingId) } },
      { $group: { _id: '$listing', avgRating: { $avg: '$rating' }, total: { $sum: 1 } } },
    ]);

    res.status(200).json(
      result[0] || { avgRating: 0, total: 0 },
    );
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};


const updateFeedback = (req, res) => saveReview(req, res, { partial: true });

const deleteFeedback = async(req, res) => {
  try {
    const { listingId } = req.params;
    const { userId } = req;

    const newFeedback = await Feedback.findOneAndDelete(
      { user: userId, listing: listingId },
    );

    res.status(200).json({
      message: 'Feedback deleted successfully',
      data: newFeedback,
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

export { addFeedback, getFeedbacks, getListingAverageRating, updateFeedback, deleteFeedback };
