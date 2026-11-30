/**
 * One-shot migration: accounts deleted before phone/email release existed
 * still hold their real phone and email, which blocks re-registration. This
 * releases them (and revokes their sessions) exactly as a delete does today.
 *
 * Safe to run more than once. Login, signup and the admin panel also release
 * these accounts on demand, so running it is tidy-up, not a requirement.
 *
 * Usage:
 *   node scripts/releaseDeletedUsers.js
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/user.model.js';
import { releaseIfDeleted } from '../services/userStatus.service.js';

const run = async () => {
  try {
    await connectDB();
    const deleted = await User.find({ status: 'deleted' }).lean();
    let released = 0;
    for (const user of deleted) {
      if (await releaseIfDeleted(user)) released += 1;
    }
    console.log(`Deleted accounts: ${deleted.length}. Released now: ${released}.`);
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('releaseDeletedUsers failed:', err);
    process.exit(1);
  }
};

run();
