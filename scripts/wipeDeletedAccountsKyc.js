/**
 * One-shot clean-up: accounts deleted before account deletion wiped KYC data
 * still hold their Aadhaar / PAN / face verification details. This wipes
 * them, exactly as deleting an account does now, and releases their Aadhaar.
 *
 * Only touches accounts whose status is "deleted". Safe to run more than once.
 *
 * Usage:
 *   node scripts/wipeDeletedAccountsKyc.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/user.model.js';
import KycIdentity from '../models/kycIdentity.model.js';

const run = async () => {
  try {
    await connectDB();
    const deleted = await User.find({ status: 'deleted' }).select('_id').lean();
    const ids = deleted.map((u) => u._id);

    const res = await User.updateMany(
      { _id: { $in: ids } },
      {
        $set: {
          aadhaar: false,
          face: false,
          faceUrl: '',
          faceMatchPercent: 0,
          meonKyc: { status: 'not_started' },
        },
      },
    );
    const released = await KycIdentity.deleteMany({ user: { $in: ids } });

    console.log(`Deleted accounts: ${ids.length}. KYC data wiped on: ${res.modifiedCount}. Aadhaar claims released: ${released.deletedCount}.`);
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('wipeDeletedAccountsKyc failed:', err);
    process.exit(1);
  }
};

run();
