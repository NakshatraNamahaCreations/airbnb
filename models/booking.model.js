import mongoose from 'mongoose';
import { BOOKING_STATUS_ALL, BOOKING_PAYMENT_TTL_MIN } from '../constants/payment.js';

const bookingSchema = new mongoose.Schema({
  listingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true },
  // The listing's host when booked (for host earnings and payouts).
  hostId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
  guestId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User',    required: true, index: true },

  checkInDate:  { type: Date, required: true },
  checkOutDate: { type: Date, required: true },
  guests: {
    adults:   { type: Number, default: 0 },
    children: { type: Number, default: 0 },
    infants:  { type: Number, default: 0 },
    pets:     { type: Number, default: 0 },
  },

  message: { type: String },

  status: {
    type: String,
    enum: BOOKING_STATUS_ALL,
    default: 'pending_payment',
    index: true,
  },

  // money (paise — integer)
  amountPaise:     { type: Number, required: true, min: 0 },
  subtotalPaise:   { type: Number, default: 0 },     // nights * pricePerNight (no fee/tax)
  taxPaise:        { type: Number, default: 0 },
  serviceFeePaise: { type: Number, default: 0 },
  currency:        { type: String, default: 'INR' },

  // Tax facts as they were when booked, for GST and TDS reports. Hosts can
  // later change their GST status and listings can be deleted, so these are
  // copied rather than looked up.
  taxSnapshot: {
    propertyState:     { type: String },
    propertyStateCode: { type: String }, // 2-digit GST state code
    hostGstin:         { type: String },
    hostPanLast4:      { type: String },
    hostEntityType:    { type: String },
    hostStateCode:     { type: String }, // host's billing state: where GST on commission is due
  },

  // Tax document numbers (services/invoiceNumber.service.js), set only while tax is on.
  invoices: {
    stay:       { type: String },   // to the guest, when the platform owes the stay GST
    commission: { type: String },   // to the host, for the commission
    creditNotes: [{
      number:       { type: String },
      for:          { type: String, enum: ['stay', 'commission'] }, // which invoice it reduces
      refundPaise:  { type: Number }, // stay notes: what the guest got back
      taxablePaise: { type: Number }, // reduction in taxable value
      gstPaise:     { type: Number }, // reduction in GST
      issuedAt:     { type: Date },
    }],
  },

  // Full money breakdown, fixed when the booking is ordered (services/pricing.service.js).
  // taxPaise above equals pricing.stayGstPaise. Bookings made before this existed have none.
  pricing: {
    nights:             { type: Number },
    nightlyPricePaise:  { type: Number },
    subtotalPaise:      { type: Number },
    stayGstRatePct:     { type: Number },
    stayGstPaise:       { type: Number },
    guestTotalPaise:    { type: Number },
    gstLiability:       { type: String, enum: ['none', 'platform', 'host'] },
    commissionPct:      { type: Number },
    commissionGstPct:   { type: Number },
    tdsPct:             { type: Number },
    tcsPct:             { type: Number },
    commissionPaise:    { type: Number },
    commissionGstPaise: { type: Number },
    tdsPaise:           { type: Number },
    tcsPaise:           { type: Number },
    stayGstToHostPaise: { type: Number },
    hostPayoutPaise:    { type: Number },
    platformRetainsPaise: { type: Number },
    // Set when the booking is cancelled: the host's share of what wasn't refunded.
    settlement: {
      keptSubtotalPaise:  { type: Number },
      keptStayGstPaise:   { type: Number },
      commissionPaise:    { type: Number },
      commissionGstPaise: { type: Number },
      tdsPaise:           { type: Number },
      tcsPaise:           { type: Number },
      stayGstToHostPaise: { type: Number },
      hostPayoutPaise:    { type: Number },
      settledAt:          { type: Date },
    },
  },

  // razorpay (denormalised onto the booking per spec)
  razorpayOrderId:   { type: String, index: true },
  razorpayPaymentId: { type: String, sparse: true, unique: true }, // idempotency
  razorpaySignature: { type: String },

  // policy snapshot at booking time (so future listing edits don't change refund math)
  cancellationPolicy: { type: String, enum: ['flexible', 'moderate', 'strict'], default: 'moderate' },
  // The policy's rules and refund check-in time when the booking was ordered
  // (services/refundPolicy.service.js). Older bookings have none and use the
  // built-in rules from midnight UTC.
  cancellationTerms: {
    policy:         { type: String },
    checkInTimeIst: { type: String },
    rules:          { type: [{ hoursBefore: Number, refundPct: Number, _id: false }], default: undefined },
  },

  // lifecycle timestamps
  confirmedAt:  { type: Date },
  cancelledAt:  { type: Date },
  expiresAt:    { type: Date, index: true }, // for pending_payment cleanup

  // cancellation / refund details
  cancellationReason: { type: String },
  cancelledByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  refundAmountPaise:  { type: Number, default: 0 },
  // Part of refundAmountPaise the platform paid for (an admin's goodwill
  // refund): it does not reduce what the host earns.
  platformBorneRefundPaise: { type: Number, default: 0 },
  refundStatus:       { type: String }, // 'initiated' | 'processed' | 'failed'
  // Part of refundAmountPaise that failed at Razorpay and hasn't been sent
  // again (mirrors Payment.refundOwedPaise). refundAmountPaise stays what the
  // guest is owed in all, so the host's share doesn't move with a failure.
  refundOwedPaise:    { type: Number, default: 0 },
  // Held while the host's share and credit notes are being brought in line
  // with a refund (bookingLifecycle.withSettleLock); expires on its own.
  settleLockUntil:    { type: Date },
  razorpayRefundId:   { type: String },

  // legacy
  rejectionReason: { type: String },
  completedAt:     { type: Date },
}, { timestamps: true });

// Helpful indexes
bookingSchema.index({ listingId: 1, status: 1, checkInDate: 1, checkOutDate: 1 });
bookingSchema.index({ razorpayOrderId: 1 });

const Booking = mongoose.model('Booking', bookingSchema);

export { BOOKING_STATUS_ALL as BOOKING_STATUS, BOOKING_PAYMENT_TTL_MIN };
export default Booking;
