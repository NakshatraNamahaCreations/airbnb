import mongoose from 'mongoose';

/**
 * One line of what a host is owed.
 *
 *   kind 'booking'     created when a booking is confirmed: the host's share
 *                      (services/pricing.service.js). Reduced in place if the
 *                      booking is cancelled before it is paid out.
 *   kind 'adjustment'  a correction after the booking line was already paid
 *                      out (usually negative: a later refund), taken from the
 *                      host's next payout.
 *
 * A line can be paid once `payableFrom` has passed (check-in time + the
 * payout delay). Status:
 *   open       not in a payout yet
 *   in_payout  claimed by a payout that isn't marked paid yet
 *   paid       paid out
 *   void       nothing to pay (e.g. fully refunded before payout)
 */
const hostEarningSchema = new mongoose.Schema({
  hostId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  bookingId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
  listingId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Listing' },
  kind:        { type: String, enum: ['booking', 'adjustment'], required: true },
  amountPaise: { type: Number, required: true },
  payableFrom: { type: Date, required: true, index: true },
  status:      { type: String, enum: ['open', 'in_payout', 'paid', 'void'], default: 'open', index: true },
  payoutId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Payout', index: true },
  note:        { type: String },
}, { timestamps: true });

// One booking line per booking.
hostEarningSchema.index(
  { bookingId: 1, kind: 1 },
  { unique: true, partialFilterExpression: { kind: 'booking' } },
);

const HostEarning = mongoose.model('HostEarning', hostEarningSchema);

export default HostEarning;
