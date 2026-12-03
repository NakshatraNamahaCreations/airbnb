import mongoose from 'mongoose';

/**
 * One row per Aadhaar that is verified on an active account. `aadhaarKey` is
 * unique, so the database itself refuses a second account for the same
 * Aadhaar, even when two verifications finish at the same moment.
 *
 * Only a keyed one-way hash is stored here (see aadhaarGuard.service.js), never
 * the Aadhaar number, name or date of birth. Deleting the account removes its
 * row, which lets the same person verify a fresh registration.
 */
const kycIdentitySchema = new mongoose.Schema(
  {
    aadhaarKey: { type: String, required: true, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true },
);

const KycIdentity = mongoose.model('KycIdentity', kycIdentitySchema);

export default KycIdentity;
