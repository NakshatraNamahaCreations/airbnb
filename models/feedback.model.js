import mongoose from 'mongoose';

const feedbackSchema = new mongoose.Schema({
  listing: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  rating: {
    type: Number,
    min: 1,
    max: 5,
    required: true,
    validate: { validator: Number.isInteger, message: 'rating must be a whole number' },
  },
  // Optional: a guest may leave a rating without writing anything.
  reviewText: { type: String, default: '', maxlength: 1000 },
}, { timestamps: true });

// One review per guest per listing.
feedbackSchema.index({ user: 1, listing: 1 }, { unique: true });

const Feedback = mongoose.model('Feedback', feedbackSchema);

export default Feedback;
