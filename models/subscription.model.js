import mongoose from 'mongoose';

const SUBSCRIPTION_STATUS = ['pending_payment', 'active', 'expired', 'cancelled', 'failed'];

const subscriptionSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  plan:   { type: String, required: true }, // 'host_plan' (or the retired 'premium_monthly')

  // What was sold, copied from platform settings when ordered, so a later
  // price or length change never alters this row.
  planOptionId:  { type: String },          // which of the admin's plans (unset on grants and older rows)
  planName:      { type: String },
  basePaise:     { type: Number },          // price before GST
  gstPaise:      { type: Number, default: 0 },
  gstRatePct:    { type: Number, default: 0 },
  durationCount: { type: Number },
  durationUnit:  { type: String, enum: ['month', 'year'] },
  invoiceNumber: { type: String },
  // Host's GST state (from their tax details) when ordered: where the GST on
  // the plan is due.
  billingStateCode: { type: String },

  // Refunds of this payment (admin or Razorpay dashboard). A full refund
  // cancels the period it paid for; a partial one leaves it active.
  refundedPaise: { type: Number, default: 0 },
  creditNotes: [{
    number:       { type: String },
    refundPaise:  { type: Number },
    taxablePaise: { type: Number },
    gstPaise:     { type: Number },
    issuedAt:     { type: Date },
  }],

  status: { type: String, enum: SUBSCRIPTION_STATUS, default: 'pending_payment', index: true },

  amountPaise: { type: Number, required: true, min: 0 },
  currency:    { type: String, default: 'INR' },

  // origin of the subscription
  source: { type: String, enum: ['razorpay', 'admin_grant'], default: 'razorpay', index: true },

  // razorpay (only set when source === 'razorpay')
  razorpayOrderId:   { type: String, index: true },
  razorpayPaymentId: { type: String, sparse: true, unique: true }, // idempotency
  razorpaySignature: { type: String },

  // admin-grant metadata (only set when source === 'admin_grant')
  grantedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  grantReason:      { type: String },

  // entitlement
  activeFrom:  { type: Date },
  activeUntil: { type: Date, index: true },

  // expiry of the pending intent (if never verified)
  expiresAt:   { type: Date, index: true },

  // last payment that activated/renewed
  lastPaymentAt: { type: Date },
}, { timestamps: true });

subscriptionSchema.index({ userId: 1, status: 1 });

const Subscription = mongoose.model('Subscription', subscriptionSchema);

export { SUBSCRIPTION_STATUS };
export default Subscription;
