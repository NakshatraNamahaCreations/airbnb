/**
 * Removes the Aadhaar / PAN / face verification from accounts verified with
 * an Aadhaar ending in the given four digits, so that Aadhaar can be verified
 * on another account. The accounts themselves stay (login, bookings,
 * listings untouched); they just become "not verified" and can do KYC again.
 *
 * Without --yes it only SHOWS what would be reset.
 *
 * Usage:
 *   node scripts/resetKyc.js 1234            # preview
 *   node scripts/resetKyc.js 1234 --yes      # reset all accounts with ...1234
 *   node scripts/resetKyc.js 1234 --yes --user <userId>   # just one account
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/user.model.js';
import KycIdentity from '../models/kycIdentity.model.js';

const args = process.argv.slice(2);
const last4 = String(args[0] || '').replace(/\D/g, '');
const confirm = args.includes('--yes');
const onlyUser = args.includes('--user') ? args[args.indexOf('--user') + 1] : null;

const run = async () => {
  if (last4.length !== 4) {
    console.error('Give the LAST 4 digits of the Aadhaar, e.g.: node scripts/resetKyc.js 1234');
    process.exit(1);
  }
  try {
    await connectDB();
    const filter = {
      $or: [{ aadhaar: true }, { face: true }],
      'meonKyc.aadhaar.maskedAadhaar': { $regex: `${last4}\\s*$` },
    };
    if (onlyUser) filter._id = onlyUser;
    const users = await User.find(filter).select('phone name status meonKyc.aadhaar.name').lean();

    if (!users.length) {
      console.log(`No verified account with an Aadhaar ending in ${last4}. Nothing to reset.`);
    } else {
      console.log(`${confirm ? 'Resetting' : 'Would reset'} KYC on ${users.length} account(s) with an Aadhaar ending in ${last4}:`);
      for (const u of users) {
        console.log(`  user ${u._id}  phone ${u.phone}  status ${u.status}  Aadhaar name "${u.meonKyc?.aadhaar?.name || ''}"`);
      }
      if (confirm) {
        const ids = users.map((u) => u._id);
        await User.updateMany(
          { _id: { $in: ids } },
          {
            $set: { aadhaar: false, face: false, faceUrl: '', faceMatchPercent: 0, meonKyc: { status: 'not_started' } },
            $unset: { faceTxnId: '', faceStartedAt: '' },
          },
        );
        const released = await KycIdentity.deleteMany({ user: { $in: ids } });
        console.log(`Done: KYC reset on ${ids.length} account(s), ${released.deletedCount} Aadhaar claim(s) released.`);
        console.log('This Aadhaar can now be verified on another account.');
      } else {
        console.log('\nPreview only. Add --yes to reset.');
      }
    }
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('resetKyc failed:', err);
    process.exit(1);
  }
};

run();
