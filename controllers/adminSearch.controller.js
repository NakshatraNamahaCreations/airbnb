/**
 * The admin panel's top bar: one search across users, listings, bookings and
 * payments, and the list of things waiting on an admin (the bell).
 * Read-only; open to every admin role.
 */
import mongoose from 'mongoose';

import User from '../models/user.model.js';
import Listing from '../models/listing.model.js';
import Booking from '../models/booking.model.js';
import Payment from '../models/payment.model.js';
import listingVisibility from '../services/listingVisibility.service.js';
import { escapeRegex } from '../utils/pagination.js';
import { serverError } from '../utils/serverError.js';
import { viewRules as listingViewRules } from './listingAdmin.controller.js';
import { kycQueueRules } from './kycAdmin.controller.js';
import { paymentViewRules } from './paymentAdmin.controller.js';
import { payoutCounts } from './payout.controller.js';

const PER_TYPE = 5;
const MIN_LENGTH = 2;
const MAX_LENGTH = 100;
const isOid = (v) => /^[0-9a-f]{24}$/i.test(String(v));

/* -------------------------------------------------------------------------- */
/* search                                                                     */
/* -------------------------------------------------------------------------- */

const person = (u) => ({
  _id: u._id,
  name: u.name || null,
  // A deleted account's contact details are replaced; show the originals.
  phone: u.deletedPhone || u.phone || null,
  email: u.deletedEmail || (u.status === 'deleted' ? null : u.email) || null,
  roles: u.roles || [],
  status: u.status || 'active',
  profileImage: u.profileImage || null,
});

/**
 * GET /admin/search?q= — up to 5 of each: users (name, phone, email, id),
 * listings (title, city, id), bookings (id, Razorpay ids, or a matching
 * guest), payments (id or Razorpay ids). Fields are an allowlist.
 */
const globalSearch = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, MAX_LENGTH);
    if (q.length < MIN_LENGTH) {
      return res.status(200).json({ data: { q, users: [], listings: [], bookings: [], payments: [] } });
    }
    const rx = { $regex: escapeRegex(q), $options: 'i' };
    const id = isOid(q) ? new mongoose.Types.ObjectId(q) : null;
    // A phone typed with spaces or +91 still finds the number.
    const digits = q.replace(/\D/g, '');
    const phoneRx = digits.length >= 4 ? { $regex: escapeRegex(digits.slice(-10)) } : null;

    const userOr = [{ name: rx }, { email: rx }, { deletedEmail: rx }, { phone: rx }, { deletedPhone: rx }];
    if (phoneRx) userOr.push({ phone: phoneRx }, { deletedPhone: phoneRx });
    if (id) userOr.push({ _id: id });

    const [users, listings, guests] = await Promise.all([
      User.find({ $or: userOr })
        .select('name phone email deletedPhone deletedEmail roles status profileImage')
        .sort({ createdAt: -1 }).limit(PER_TYPE).lean(),
      Listing.find({ $or: [{ title: rx }, { city: rx }, ...(id ? [{ _id: id }] : [])] })
        .select('title city state status imageUrls hostInactive')
        .sort({ createdAt: -1 }).limit(PER_TYPE).lean(),
      // Bookings by a matching guest (more than the 5 shown, to find their bookings).
      User.find({ $or: userOr }).select('_id').limit(50).lean(),
    ]);

    const bookingOr = [{ razorpayPaymentId: rx }, { razorpayOrderId: rx }];
    if (guests.length) bookingOr.push({ guestId: { $in: guests.map((g) => g._id) } });
    if (id) bookingOr.push({ _id: id });
    const paymentOr = [{ razorpayPaymentId: rx }, { razorpayOrderId: rx }];
    if (id) paymentOr.push({ _id: id }, { bookingId: id });

    const [bookings, payments] = await Promise.all([
      Booking.find({ $or: bookingOr })
        .select('status checkInDate checkOutDate listingId guestId amountPaise createdAt')
        .populate('listingId', 'title city')
        .populate('guestId', 'name')
        .sort({ createdAt: -1 }).limit(PER_TYPE).lean(),
      Payment.find({ $or: paymentOr })
        .select('amount status razorpayPaymentId bookingId meta.kind createdAt')
        .sort({ createdAt: -1 }).limit(PER_TYPE).lean(),
    ]);

    return res.status(200).json({
      data: {
        q,
        users: users.map(person),
        listings: listings.map((l) => ({
          _id: l._id,
          title: l.title || null,
          city: l.city || null,
          status: l.status || null,
          hiddenByHost: Boolean(l.hostInactive),
          image: l.imageUrls?.[0] || null,
        })),
        bookings: bookings.map((b) => ({
          _id: b._id,
          status: b.status,
          checkInDate: b.checkInDate,
          checkOutDate: b.checkOutDate,
          amountPaise: b.amountPaise || 0,
          listing: b.listingId && typeof b.listingId === 'object' ? { title: b.listingId.title || null, city: b.listingId.city || null } : null,
          guest: b.guestId && typeof b.guestId === 'object' ? { name: b.guestId.name || null } : null,
        })),
        payments: payments.map((p) => ({
          _id: p._id,
          amount: p.amount || 0,
          status: p.status || null,
          kind: p.bookingId ? 'booking' : p.meta?.kind === 'subscription' ? 'plan' : 'other',
          razorpayPaymentId: p.razorpayPaymentId || null,
          createdAt: p.createdAt || null,
        })),
      },
    });
  } catch (err) {
    return serverError(req, res, err);
  }
};

/* -------------------------------------------------------------------------- */
/* attention (the bell)                                                       */
/* -------------------------------------------------------------------------- */

/**
 * GET /admin/attention — what is waiting on an admin, each with a count
 * worked out with the same rule as the page it links to:
 *   listings_review   listings waiting for approval   → Listings, "Waiting for review"
 *   kyc_review        KYC needing a decision          → KYC, "Needs review"
 *   refunds_owed      failed refunds not sent again   → Payments, "Refund owed"
 *   payouts_ready     hosts who can be paid now       → Payouts, "Due" (ready)
 *   payouts_waiting   payouts made, transfer not recorded → Payouts, "Pending"
 * Only items with something waiting are returned.
 */
const attention = async (req, res) => {
  try {
    const [visibility, payouts] = await Promise.all([listingVisibility.rules(), payoutCounts()]);
    const [listingsReview, kycReview, refundsOwed] = await Promise.all([
      Listing.countDocuments(listingViewRules(visibility.planRequired).review),
      User.countDocuments(kycQueueRules().review),
      Payment.countDocuments(paymentViewRules().owed),
    ]);
    const items = [
      { key: 'listings_review', count: listingsReview, href: '/listings?view=review' },
      { key: 'kyc_review', count: kycReview, href: '/kyc?view=review' },
      { key: 'refunds_owed', count: refundsOwed, href: '/payments?view=owed' },
      { key: 'payouts_ready', count: payouts.ready, href: '/payouts?tab=due' },
      { key: 'payouts_waiting', count: payouts.pending, href: '/payouts?tab=pending' },
    ].filter((i) => i.count > 0);
    return res.status(200).json({ data: { total: items.reduce((s, i) => s + i.count, 0), items } });
  } catch (err) {
    return serverError(req, res, err);
  }
};

export { globalSearch, attention };
