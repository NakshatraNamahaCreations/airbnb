/**
 * One-off clean-up: listings whose host was suspended or deleted before
 * listings were hidden automatically, and listings whose owner account no
 * longer exists, are still shown in search. This marks them `hostInactive`
 * exactly as suspending or deleting the host does today.
 *
 * Dry run by default: prints what would change and writes nothing to the
 * database. Every run (dry or not) first saves the affected listings, as
 * they are now, to a JSON file in backups/ so the change can be undone.
 *
 * Usage:
 *   node scripts/hideInactiveHostListings.js            # dry run + dump
 *   node scripts/hideInactiveHostListings.js --apply    # dump, then hide
 *
 * Undo (per listing): unset `hostInactive`. The dump lists the ids.
 * Bookings are not touched. Guests with a booking can still open the listing.
 * Safe to run more than once: listings already marked are skipped.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import Listing from '../models/listing.model.js';
import User from '../models/user.model.js';

const APPLY = process.argv.includes('--apply');
const here = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = path.resolve(here, '..', 'backups');

/** Listings not yet marked, with the reason their owner makes them hidden. */
export const findAffected = async () => {
  const unmarked = await Listing.find({ hostInactive: null }).select('_id hostId').lean();
  const hostIds = [...new Set(unmarked.map((l) => String(l.hostId)).filter((id) => mongoose.isValidObjectId(id)))];
  const hosts = await User.find({ _id: { $in: hostIds } }).select('_id status').lean();
  // A user found without a status is active (the schema default), not missing.
  const statusOf = new Map(hosts.map((h) => [String(h._id), h.status || 'active']));

  const byReason = { suspended: [], deleted: [], missing: [] };
  for (const l of unmarked) {
    const key = l.hostId ? String(l.hostId) : null;
    if (!key || !statusOf.has(key)) byReason.missing.push(l._id);
    else if (statusOf.get(key) === 'suspended' || statusOf.get(key) === 'deleted') byReason[statusOf.get(key)].push(l._id);
  }
  return byReason;
};

/** Save the full current documents so the change can be checked or undone. */
const dump = async (ids) => {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(BACKUP_DIR, `listings-before-host-hide-${stamp}.json`);
  const docs = await Listing.collection.find({ _id: { $in: ids } }).toArray();
  fs.writeFileSync(file, JSON.stringify(docs, null, 2));
  // Read it back: never change anything without a dump we can open.
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (saved.length !== ids.length) throw new Error(`dump has ${saved.length} listings, expected ${ids.length}`);
  return file;
};

export const run = async ({ apply = APPLY, log = console.log } = {}) => {
  const byReason = await findAffected();
  const ids = [...byReason.suspended, ...byReason.deleted, ...byReason.missing];
  log(`Listings to hide: ${ids.length} (host suspended ${byReason.suspended.length}, deleted ${byReason.deleted.length}, owner missing ${byReason.missing.length}).`);
  if (!ids.length) return { byReason, hidden: 0, file: null };

  const file = await dump(ids);
  log(`Saved their current state to ${file}`);

  if (!apply) {
    log('Dry run: nothing changed. Run again with --apply to hide them.');
    return { byReason, hidden: 0, file };
  }

  let hidden = 0;
  for (const reason of ['suspended', 'deleted', 'missing']) {
    if (!byReason[reason].length) continue;
    // `hostInactive: null` again, so a listing marked meanwhile is left alone.
    const r = await Listing.updateMany(
      { _id: { $in: byReason[reason] }, hostInactive: null },
      { $set: { hostInactive: reason } },
    );
    hidden += r.modifiedCount;
  }
  log(`Hidden now: ${hidden}.`);
  return { byReason, hidden, file };
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await connectDB();
    await run();
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    console.error('hideInactiveHostListings failed:', err.message);
    process.exit(1);
  }
}
