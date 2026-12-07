import mongoose from 'mongoose';

const featuredAreaSchema = new mongoose.Schema({
  name: { type: String, required: true },
  location: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], required: true },
  },
  radiusKm: { type: Number, default: 3 },
  imageUrl: String, // not shown in the app; kept for older records
  // Switched off: kept, but left out of the app's home screen.
  active: { type: Boolean, default: true },
  // Position on the app's home screen, lowest first.
  order: { type: Number, default: 0 },
}, { timestamps: true });

featuredAreaSchema.index({ location: '2dsphere' });

const FeaturedArea = mongoose.model('FeaturedArea', featuredAreaSchema);

export default FeaturedArea;
