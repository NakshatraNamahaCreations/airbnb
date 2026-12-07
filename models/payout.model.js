import mongoose from 'mongoose';

/**
 * Money sent to one host in one bank transfer, covering a set of earning
 * lines (HostEarning.payoutId points here).
 *
 *   pending    created; the team still has to make the transfer
 *   paid       transfer made, bank reference recorded
 *   cancelled  not made; its earning lines went back to open
 */
const payoutSchema = new mongoose.Schema({
  hostId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  amountPaise:  { type: Number, required: true, min: 1 },
  currency:     { type: String, default: 'INR' },
  lineCount:    { type: Number, default: 0 },
  status:       { type: String, enum: ['pending', 'paid', 'cancelled'], default: 'pending', index: true },

  // Where it was sent, as it was when the payout was created.
  bank: {
    holderName:   { type: String },
    accountLast4: { type: String },
    ifsc:         { type: String },
  },

  reference:          { type: String }, // bank UTR / transaction reference
  paidAt:             { type: Date },
  note:               { type: String },
  createdByAdminId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  paidByAdminId:      { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  cancelledByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  cancelledAt:        { type: Date },
}, { timestamps: true });

const Payout = mongoose.model('Payout', payoutSchema);

export default Payout;
