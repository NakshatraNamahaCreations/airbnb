import mongoose from 'mongoose';

/**
 * One row per (listing, night) held by a confirmed booking.
 *
 * The unique index is what makes double booking impossible: two bookings for
 * the same listing can never both hold the same night, even when their
 * payments are confirmed at the same instant. Rows are created when a booking
 * is confirmed and deleted when it is cancelled.
 *
 * `night` is the UTC midnight of the calendar day the guest sleeps there
 * (check-in day up to, but not including, check-out day).
 */
const bookingNightSchema = new mongoose.Schema({
  listingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true },
  night:     { type: Date, required: true },
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
}, { timestamps: true });

bookingNightSchema.index({ listingId: 1, night: 1 }, { unique: true });

const BookingNight = mongoose.model('BookingNight', bookingNightSchema);

export default BookingNight;
