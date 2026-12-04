/**
 * Shows which accounts are verified with an Aadhaar ending in the given four
 * digits (we only ever store the masked number), so an admin can see why a
 * new KYC is blocked with "Aadhaar already verified on another account".
 * Read-only: changes nothing.
 *
 * To free the Aadhaar, delete the account that should no longer hold it
 * (admin panel → user → Delete, or the user deletes it in the app). That
 * releases the Aadhaar and wipes the account's KYC data.
 *
 * Usage:
 *   node scripts/findAadhaarHolder.js 1234
 *   node scripts/findAadhaarHolder.js 1234 "Name As On Aadhaar"   (narrower)
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/user.model.js';
import KycIdentity from '../models/kycIdentity.model.js';

const normName = (s = '') =>
  String(s).toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();

const run = async () => {
  const last4 = String(process.argv[2] || '').replace(/\D/g, '');
  const name = normName(process.argv[3] || '');
  if (last4.length !== 4) {
    console.error('Give the LAST 4 digits of the Aadhaar, e.g.: node scripts/findAadhaarHolder.js 1234');
    process.exit(1);
  }
  try {
    await connectDB();
    const users = await User.find({
      aadhaar: true,
      'meonKyc.aadhaar.maskedAadhaar': { $regex: `${last4}\\s*$` },
    })
      .select('phone name status createdAt meonKyc.aadhaar.name meonKyc.aadhaar.dob meonKyc.updatedAt')
      .sort({ createdAt: 1 })
      .lean();

    const matches = users.filter((u) => !name || normName(u.meonKyc?.aadhaar?.name) === name);
    if (!matches.length) {
      console.log(`No verified account with an Aadhaar ending in ${last4}${name ? ' for that name' : ''}.`);
    } else {
      console.log(`Accounts verified with an Aadhaar ending in ${last4}:`);
      for (const u of matches) {
        const claimed = await KycIdentity.exists({ user: u._id });
        console.log(
          `  user ${u._id}  phone ${u.phone}  status ${u.status}  app name "${u.name || ''}"` +
          `  Aadhaar name "${u.meonKyc?.aadhaar?.name || ''}"  verified ${new Date(u.meonKyc?.updatedAt || u.createdAt).toISOString().slice(0, 10)}` +
          (claimed ? '  [holds the Aadhaar]' : ''),
        );
      }
      console.log('\nActive accounts above block new KYC with this Aadhaar. Delete the one(s) that should not keep it.');
    }
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('findAadhaarHolder failed:', err);
    process.exit(1);
  }
};

run();
