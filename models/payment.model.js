import mongoose from 'mongoose';

const PAYMENT_STATUS = ['created', 'captured', 'failed', 'refunded', 'partially_refunded'];

const paymentSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', index: true },
  amount: { type: Number, required: true },
  currency: { type: String, default: 'INR' },
  status: { type: String, enum: PAYMENT_STATUS, default: 'created', index: true },
  provider: { type: String, default: 'razorpay' },
  razorpayOrderId: { type: String },
  razorpayPaymentId: { type: String, index: { unique: true, sparse: true } },
  razorpaySignature: { type: String },
  // Refunds are changed only through services/paymentRefunds.service.js.
  refundedAmount: { type: Number, default: 0 },   // sent back (failed refunds not counted)
  refundOwedPaise: { type: Number, default: 0 },  // a refund failed and hasn't been sent again
  refundsRev: { type: Number, default: 0 },       // bumped on every refund change
  refunds: [{
    refundId: String,         // null when Razorpay refused to start it
    amount: Number,
    reason: String,
    status: String,           // Razorpay's: pending / processed / failed (or 'initiated'); 'paid_outside' when the team paid it another way
    reference: String,        // paid_outside: the bank transfer reference
    bearer: { type: String, enum: ['host', 'platform'] }, // admin refunds of a booking
    createdAt: { type: Date, default: Date.now },
    failedAt: Date,
    processedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  }],
  failureReason: { type: String },
  capturedAt: { type: Date },
  meta: { type: Object, default: {} },
}, { timestamps: true });

const Payment = mongoose.model('Payment', paymentSchema);

export { PAYMENT_STATUS };
export default Payment;
