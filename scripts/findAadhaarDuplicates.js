/**
 * Lists ACTIVE accounts that share the same verified Aadhaar (accounts
 * created while duplicates were still possible). Read-only: changes nothing.
 *
 * Keep the account the person really uses and delete the others (admin
 * panel, or the user deletes it in the app). Deleting releases the Aadhaar
 * and wipes that account's KYC data, so the person can verify again.
 *
 * Usage:
 *   node scripts/findAadhaarDuplicates.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/user.model.js';
import { aadhaarKey } from '../services/aadhaarGuard.service.js';

const run = async () => {
  try {
    await connectDB();
    const users = await User.find({ aadhaar: true, status: { $ne: 'deleted' } })
      .select('phone name createdAt meonKyc.aadhaar meonKyc.updatedAt')
      .lean();

    const groups = new Map();
    for (const u of users) {
      const key = aadhaarKey(u.meonKyc?.aadhaar);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(u);
    }

    const shared = [...groups.values()].filter((g) => g.length > 1);
    console.log(`Verified active accounts: ${users.length}. Aadhaars used by more than one account: ${shared.length}.`);
    shared.forEach((g, i) => {
      console.log(`\nAadhaar #${i + 1} (…${String(g[0].meonKyc?.aadhaar?.maskedAadhaar || '').slice(-4)}) is verified on ${g.length} active accounts:`);
      g.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
      for (const u of g) {
        console.log(`  user ${u._id}  phone ${u.phone}  name "${u.name || ''}"  created ${new Date(u.createdAt).toISOString().slice(0, 10)}`);
      }
    });

    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('findAadhaarDuplicates failed:', err);
    process.exit(1);
  }
};

run();
