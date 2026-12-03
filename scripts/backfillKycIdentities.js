/**
 * One-shot migration for "one Aadhaar = one active account": records the
 * Aadhaar of every active account that was verified before KycIdentity
 * existed, so the database-level duplicate guard covers them too.
 *
 * Only ADDS rows to the kycidentities collection; never changes or deletes a
 * user. When two active accounts already share an Aadhaar (verified before
 * the duplicate check existed), the one verified first keeps it and the
 * others are listed so an admin can review them.
 *
 * Safe to run more than once. Not required for the check itself: new
 * verifications already compare against these accounts directly.
 *
 * Usage:
 *   node scripts/backfillKycIdentities.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/user.model.js';
import KycIdentity from '../models/kycIdentity.model.js';
import { aadhaarKey } from '../services/aadhaarGuard.service.js';

const run = async () => {
  try {
    await connectDB();
    await KycIdentity.init();

    const users = await User.find({ aadhaar: true, status: { $ne: 'deleted' } })
      .select('meonKyc.aadhaar meonKyc.updatedAt createdAt')
      .lean();
    // Earliest verification first, so the original holder keeps the Aadhaar.
    users.sort((a, b) =>
      new Date(a.meonKyc?.updatedAt || a.createdAt) - new Date(b.meonKyc?.updatedAt || b.createdAt));

    let added = 0;
    let already = 0;
    let noData = 0;
    const duplicates = [];

    for (const u of users) {
      const key = aadhaarKey(u.meonKyc?.aadhaar);
      if (!key) { noData += 1; continue; }
      const existing = await KycIdentity.findOne({ aadhaarKey: key }).lean();
      if (!existing) {
        await KycIdentity.create({ aadhaarKey: key, user: u._id });
        added += 1;
      } else if (String(existing.user) === String(u._id)) {
        already += 1;
      } else {
        duplicates.push({ user: String(u._id), sameAadhaarAs: String(existing.user) });
      }
    }

    console.log(`Verified active accounts: ${users.length}`);
    console.log(`Recorded now: ${added}, already recorded: ${already}, without Aadhaar details: ${noData}`);
    if (duplicates.length) {
      console.log(`Accounts sharing an Aadhaar with an earlier account (left unchanged, review in admin):`);
      for (const d of duplicates) console.log(`  user ${d.user}  (same Aadhaar as user ${d.sameAadhaarAs})`);
    }
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('backfillKycIdentities failed:', err);
    process.exit(1);
  }
};

run();
