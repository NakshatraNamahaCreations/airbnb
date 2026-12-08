import mongoose from 'mongoose';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter.js';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore.js';

import asyncHandler from '../middlewares/asyncHandler.js';
import { apiLogger } from '../utils/logger.js';
import { NotFoundError, ValidationError } from '../utils/error.js';

import Booking from '../models/booking.model.js';
import Listing from '../models/listing.model.js';
import razorpayService from '../services/razorpay.service.js';
import bookingLifecycle from '../services/bookingLifecycle.service.js';
import availability from '../services/availability.service.js';
import listingVisibility from '../services/listingVisibility.service.js';
import pricingService from '../services/pricing.service.js';
import settingsService from '../services/settings.service.js';
import refundPolicy from '../services/refundPolicy.service.js';
import User from '../models/user.model.js';
import taxIds from '../utils/taxIds.js';

import { verifyCheckoutSignature } from '../utils/signature.js';
import { getKeySecret } from '../config/razorpay.js';
import {
  BOOKING_PAYMENT_TTL_MIN,
  CURRENCY,
  DEFAULT_CANCELLATION_POLICY,
} from '../constants/payment.js';
import { parsePagination, buildPaginationMeta } from '../utils/pagination.js';

dayjs.extend(utc);
dayjs.extend(isSameOrAfter);
dayjs.extend(isSameOrBefore);


/* -------------------------------------------------------------------------- */
/* PRICING                                                                    */
/* -------------------------------------------------------------------------- */

const nightsBetween = (checkIn, checkOut) => {
  const a = dayjs(checkIn).utc().startOf('day');
  const b = dayjs(checkOut).utc().startOf('day');
  const n = b.diff(a, 'day');
  return n > 0 ? n : 0;
};

/**
 * Price a stay at a listing: guest total, GST, and the host's share.
 * Rates come from platform settings and the listing's / host's commission.
 */
const priceStay = async (listing, nights) => {
  const [settings, host] = await Promise.all([
    settingsService.get(),
    User.findById(listing.hostId).select('hostProfile.commissionPct hostProfile.tax.gstStatus hostProfile.tax.gstin hostProfile.tax.panLast4 hostProfile.tax.entityType hostProfile.tax.stateCode').lean(),
  ]);
  const tax = host?.hostProfile?.tax;
  const registered = tax?.gstStatus === 'registered' && !!tax?.gstin;
  const taxSnapshot = {
    propertyState: listing.state,
    propertyStateCode: taxIds.GST_STATE_CODES[listing.state],
    hostGstin: registered ? tax.gstin : undefined,
    hostPanLast4: tax?.panLast4,
    hostEntityType: tax?.entityType,
    hostStateCode: tax?.stateCode,
  };
  const quote = pricingService.quote({
    nightlyPricePaise: Math.round(Number(listing.pricePerNight) * 100),
    nights,
    commissionPct: pricingService.resolveCommissionPct({ listing, host, settings }),
    hostGstRegistered: registered,
    settings,
  });
  return { ...quote, taxSnapshot };
};

/**
 * What a guest is shown about cancelling: the policy's rules and, for this
 * stay, the deadlines (cancel at or before `until` to get `refundPct` % back;
 * after the last one, nothing). Times are exact instants; show them in India
 * time.
 */
const cancellationView = (terms, checkInDate) => {
  const { checkInAt, deadlines } = refundPolicy.deadlines(terms, checkInDate);
  return {
    policy: terms.policy,
    checkInTimeIst: terms.checkInTimeIst || null,
    checkInAt,
    rules: terms.rules.map((r) => ({ hoursBefore: r.hoursBefore, refundPct: r.refundPct })),
    deadlines: deadlines.map((d) => ({ until: d.until, refundPct: d.refundPct })),
  };
};

/** What the guest is shown (the host's share and commission are not). */
const guestBreakdown = (p) => ({
  nights: p.nights,
  nightlyPricePaise: p.nightlyPricePaise,
  subtotalPaise: p.subtotalPaise,
  taxRatePct: p.stayGstRatePct,
  taxPaise: p.stayGstPaise,
  serviceFeePaise: 0,
  amountPaise: p.guestTotalPaise,
});

/**
 * A booking as its guest may see it: what they paid and any refunds, plus
 * their invoice numbers. The host's share, commission, tax deductions and
 * the host's tax details stay on the server.
 */
const forGuest = (booking) => {
  if (!booking) return booking;
  const b = typeof booking.toObject === 'function' ? booking.toObject() : { ...booking };
  const p = b.pricing;
  delete b.pricing;
  delete b.taxSnapshot;
  delete b.hostId;
  if (p) {
    b.breakdown = {
      nights: p.nights,
      nightlyPricePaise: p.nightlyPricePaise,
      subtotalPaise: p.subtotalPaise,
      taxRatePct: p.stayGstRatePct,
      taxPaise: p.stayGstPaise,
      amountPaise: p.guestTotalPaise,
    };
  }
  if (b.checkInDate) b.cancellation = cancellationView(refundPolicy.termsOfBooking(b), b.checkInDate);
  delete b.cancellationTerms;
  if (b.invoices) {
    b.invoices = {
      stay: b.invoices.stay || null,
      creditNotes: (b.invoices.creditNotes || [])
        .filter((n) => n.for === 'stay')
        .map((n) => ({ number: n.number, refundPaise: n.refundPaise, issuedAt: n.issuedAt })),
    };
  }
  return b;
};

/**
 * Shared checks for /quote and /order: dates, listing bookable, guest counts.
 * Returns { ci, co, nights, listing, guests }.
 */
const checkStayRequest = async ({ listingId, checkInDate, checkOutDate, guests = {} }) => {
  if (!listingId || !checkInDate || !checkOutDate) {
    throw new ValidationError('VALIDATION', 'listingId, checkInDate, checkOutDate are required');
  }
  if (!mongoose.Types.ObjectId.isValid(listingId)) {
    throw new ValidationError('VALIDATION', 'invalid listingId');
  }

  // Dates are calendar days (YYYY-MM-DD), stored as UTC midnight of that day.
  // Parse them as UTC: parsing in the server's own time zone would shift
  // every date a day earlier on a server set to India time.
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  if (!DATE_RE.test(String(checkInDate)) || !DATE_RE.test(String(checkOutDate))) {
    throw new ValidationError('INVALID_DATES', 'Dates must be YYYY-MM-DD');
  }
  const ci = dayjs.utc(checkInDate).startOf('day');
  const co = dayjs.utc(checkOutDate).startOf('day');
  if (!ci.isValid() || !co.isValid() || !co.isAfter(ci)) {
    throw new ValidationError('INVALID_DATES', 'Check-out must be after check-in');
  }
  const nights = co.diff(ci, 'day');
  if (nights < 1) {
    throw new ValidationError('INVALID_DATES', 'Booking must be at least 1 night');
  }
  // Check-in can't be before today (India time).
  const todayIst = dayjs().utc().add(330, 'minute').format('YYYY-MM-DD');
  if (String(checkInDate) < todayIst) {
    throw new ValidationError('INVALID_DATES', 'Check-in date is in the past');
  }

  const listing = await Listing.findById(listingId);
  if (!listing) throw new NotFoundError('Listing not found');
  // Same rule as search: live, and (when the host plan is on) the host's plan is active.
  const visible = await listingVisibility.rules();
  if (!visible.isPublic(listing)) {
    throw new ValidationError('LISTING_UNAVAILABLE', 'Listing is not available for booking');
  }
  // The host must still be able to host, even if the listing's marker lags.
  const host = await User.findById(listing.hostId).select('status').lean();
  if (!host || host.status !== 'active') {
    throw new ValidationError('LISTING_UNAVAILABLE', 'Listing is not available for booking');
  }

  const adults   = Number(guests.adults   || 0);
  const children = Number(guests.children || 0);
  const infants  = Number(guests.infants  || 0);
  const pets     = Number(guests.pets     || 0);
  const totalGuests = adults + children;

  if (adults < 1) throw new ValidationError('ADULT_REQUIRED', 'At least one adult is required');
  if (totalGuests > listing.maxGuests) {
    throw new ValidationError('CAPACITY_EXCEEDED', `Total guests (${totalGuests}) exceed max allowed (${listing.maxGuests})`);
  }
  if (infants > (listing.maxInfants || 0)) {
    throw new ValidationError('INFANTS_EXCEEDED', `Infants (${infants}) exceed max allowed (${listing.maxInfants || 0})`);
  }
  if (pets > (listing.maxPets || 0)) {
    throw new ValidationError('PETS_EXCEEDED', `Pets (${pets}) exceed max allowed (${listing.maxPets || 0})`);
  }

  return { ci, co, nights, listing, guests: { adults, children, infants, pets } };
};

/* -------------------------------------------------------------------------- */
/* /bookings/quote                                                            */
/* -------------------------------------------------------------------------- */

/** POST /bookings/quote — the exact price before ordering. Changes nothing. */
const quoteBooking = asyncHandler(async (req, res) => {
  const { ci, co, nights, listing } = await checkStayRequest(req.body || {});
  const available = !(await availability.hasOverlap({
    listingId: listing._id,
    checkInDate: ci.toDate(),
    checkOutDate: co.toDate(),
  }));
  const p = await priceStay(listing, nights); // guestBreakdown shows only the guest's lines
  const terms = refundPolicy.termsFor(listing.cancellationPolicy, await settingsService.get());
  return res.status(200).json({
    available,
    currency: CURRENCY,
    breakdown: guestBreakdown(p),
    cancellation: cancellationView(terms, ci.toDate()),
  });
});

/* -------------------------------------------------------------------------- */
/* /bookings/order                                                            */
/* -------------------------------------------------------------------------- */

const createBookingOrder = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { message } = req.body || {};
  const { ci, co, nights, listing, guests } = await checkStayRequest(req.body || {});
  const listingId = listing._id;
  const { adults, children, infants, pets } = guests;

  // Availability check — block on confirmed bookings overlapping. (Confirming
  // the payment checks again, atomically: see bookingLifecycle.confirmPaidBooking.)
  const overlap = await availability.hasOverlap({
    listingId,
    checkInDate: ci.toDate(),
    checkOutDate: co.toDate(),
  });
  if (overlap) {
    throw new ValidationError('DATES_UNAVAILABLE', 'Selected dates are not available');
  }

  // Pricing (fixed on the booking: later rate changes never alter it)
  const { taxSnapshot, ...pricing } = await priceStay(listing, nights);
  const shown = guestBreakdown(pricing);
  const amountPaise = shown.amountPaise;
  // The cancellation terms are fixed on the booking, like the price.
  const cancellationTerms = refundPolicy.termsFor(listing.cancellationPolicy, await settingsService.get());

  // Create the pending booking first so we can use its _id as the receipt.
  const booking = await Booking.create({
    listingId,
    guestId: userId,
    checkInDate: ci.toDate(),
    checkOutDate: co.toDate(),
    guests: { adults, children, infants, pets },
    message,
    status: 'pending_payment',
    hostId: listing.hostId,
    amountPaise,
    subtotalPaise: shown.subtotalPaise,
    taxPaise: shown.taxPaise,
    serviceFeePaise: 0,
    pricing,
    taxSnapshot,
    currency: CURRENCY,
    cancellationPolicy: cancellationTerms.policy || DEFAULT_CANCELLATION_POLICY,
    cancellationTerms,
    expiresAt: new Date(Date.now() + BOOKING_PAYMENT_TTL_MIN * 60 * 1000),
  });

  // Create Razorpay order
  let order;
  try {
    order = await razorpayService.createOrder({
      amountPaise,
      receipt: String(booking._id),
      notes: {
        bookingId: String(booking._id),
        userId: String(userId),
        listingId: String(listingId),
      },
      currency: CURRENCY,
    });
  } catch (err) {
    // Rollback: don't leave an orphan pending booking
    await Booking.deleteOne({ _id: booking._id });
    apiLogger.error('razorpay.createOrder failed', { err: err.message });
    throw new ValidationError('PAYMENT_GATEWAY', 'Could not create payment order');
  }

  booking.razorpayOrderId = order.id;
  await booking.save();

  return res.status(201).json({
    bookingId: String(booking._id),
    orderId: order.id,
    amount: amountPaise,
    currency: CURRENCY,
    breakdown: shown,
    // The terms actually stored (they may have changed since the quote).
    cancellation: cancellationView(refundPolicy.termsOfBooking(booking), booking.checkInDate),
    expiresAt: booking.expiresAt,
  });
});

/* -------------------------------------------------------------------------- */
/* /bookings/verify                                                           */
/* -------------------------------------------------------------------------- */

const verifyBookingPayment = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};

  if (!bookingId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    throw new ValidationError('VALIDATION', 'bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature are required');
  }
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ValidationError('VALIDATION', 'invalid bookingId');
  }

  const booking = await Booking.findById(bookingId);
  if (!booking) throw new NotFoundError('Booking not found');

  // Ownership
  if (String(booking.guestId) !== String(userId)) {
    throw new ValidationError('FORBIDDEN', 'You cannot verify this booking');
  }

  // Order match
  if (booking.razorpayOrderId !== razorpayOrderId) {
    throw new ValidationError('ORDER_BOOKING_MISMATCH', 'Order does not belong to this booking');
  }

  // Idempotency: already confirmed
  if (booking.status === 'confirmed') {
    if (booking.razorpayPaymentId === razorpayPaymentId) {
      return res.status(200).json({ bookingId: String(booking._id), status: 'confirmed', idempotent: true });
    }
    return res.status(409).json({ code: 'ALREADY_CONFIRMED', message: 'Booking already confirmed with a different payment' });
  }

  // A captured payment can still confirm a booking whose payment window has
  // closed or whose earlier attempt failed; anything else is final.
  if (!bookingLifecycle.CONFIRMABLE.includes(booking.status)) {
    throw new ValidationError('BOOKING_NOT_PENDING', `Booking is in state ${booking.status}`);
  }

  // 1. Signature verification (HMAC of "orderId|paymentId")
  const sigOk = verifyCheckoutSignature({
    orderId: razorpayOrderId,
    paymentId: razorpayPaymentId,
    signature: razorpaySignature,
    secret: getKeySecret(),
  });
  if (!sigOk) {
    throw new ValidationError('SIGNATURE_MISMATCH', 'Payment signature verification failed');
  }

  // 2. Cross-check with Razorpay (defends against replay with someone else's payment)
  let payment;
  try {
    payment = await razorpayService.fetchPayment(razorpayPaymentId);
  } catch (err) {
    apiLogger.error('razorpay.fetchPayment failed', { err: err.message });
    throw new ValidationError('PAYMENT_GATEWAY', 'Could not verify payment with gateway');
  }

  if (payment.order_id !== razorpayOrderId) {
    throw new ValidationError('ORDER_BOOKING_MISMATCH', 'Payment order does not match booking order');
  }
  if (payment.status !== 'captured') {
    throw new ValidationError('PAYMENT_NOT_CAPTURED', `Payment status is ${payment.status}`);
  }
  if (Number(payment.amount) !== Number(booking.amountPaise)) {
    throw new ValidationError('AMOUNT_MISMATCH', 'Payment amount does not match booking amount');
  }

  // 3. Confirm — re-checks the dates atomically, so two guests paying for the
  //    same nights can't both be confirmed. The one who loses is refunded.
  const result = await bookingLifecycle.confirmPaidBooking({
    bookingId: booking._id,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
  });

  switch (result.outcome) {
    case 'confirmed':
      return res.status(200).json({ bookingId: String(booking._id), status: 'confirmed' });
    case 'already_confirmed':
      return res.status(200).json({ bookingId: String(booking._id), status: 'confirmed', idempotent: true });
    case 'dates_taken_refunded':
      return res.status(409).json({
        code: 'DATES_UNAVAILABLE_REFUNDED',
        message: 'These dates were just booked by someone else. Your payment is being refunded in full.',
        bookingId: String(booking._id),
        refundAmount: result.booking.refundAmountPaise,
      });
    case 'dates_taken_refund_failed':
      return res.status(409).json({
        code: 'DATES_UNAVAILABLE_REFUND_PENDING',
        message: 'These dates were just booked by someone else. Your refund needs manual processing; please contact support.',
        bookingId: String(booking._id),
      });
    default:
      throw new ValidationError('BOOKING_NOT_PENDING', `Booking is in state ${result.booking?.status}`);
  }
});

/* -------------------------------------------------------------------------- */
/* /bookings/:bookingId/cancel                                                */
/* -------------------------------------------------------------------------- */

const cancelBookingByGuest = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { bookingId } = req.params;
  const { reason } = req.body || {};

  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ValidationError('VALIDATION', 'invalid bookingId');
  }

  const { booking, refundPaise, policy } = await bookingLifecycle.cancelBooking({
    bookingId,
    by: 'guest',
    guestId: userId,
    reason,
  });

  return res.status(200).json({
    bookingId: String(booking._id),
    status: 'cancelled',
    refundAmount: refundPaise,
    refundCurrency: booking.currency,
    refundEstimatedDays: '5 to 7 business days',
    breakdown: { ...policy, totalRefundPaise: refundPaise },
  });
});

/**
 * GET /bookings/:bookingId/cancel-preview — what the guest would get back if
 * they cancelled now (same rules as the cancel itself). Changes nothing.
 */
const cancelPreview = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { bookingId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ValidationError('VALIDATION', 'invalid bookingId');
  }
  const booking = await Booking.findById(bookingId).lean();
  if (!booking) throw new NotFoundError('Booking not found');
  if (String(booking.guestId) !== String(userId)) {
    throw new ValidationError('FORBIDDEN', 'You cannot cancel this booking');
  }
  if (booking.status !== 'confirmed') {
    throw new ValidationError('NOT_CANCELABLE', `Booking is in state ${booking.status}`);
  }

  const { refundPaise, policy } = bookingLifecycle.previewRefund(booking);

  return res.status(200).json({
    bookingId: String(booking._id),
    amountPaid: booking.amountPaise || 0,
    refundAmount: refundPaise,
    refundCurrency: booking.currency,
    refundEstimatedDays: '5 to 7 business days',
    breakdown: { ...policy, totalRefundPaise: refundPaise },
    cancellation: cancellationView(refundPolicy.termsOfBooking(booking), booking.checkInDate),
  });
});

/* -------------------------------------------------------------------------- */
/* user-facing reads (scoped to caller)                                       */
/* -------------------------------------------------------------------------- */

const getAllBookings = asyncHandler(async (req, res) => {
  const { userId } = req;
  const { status, startDate, endDate } = req.query;
  const { page, limit, skip, sort } = parsePagination(req.query, { sort: '-updatedAt' });

  const filter = { guestId: userId };
  if (status) filter.status = status;
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate) filter.createdAt.$lte = new Date(endDate);
  }

  const [bookings, total] = await Promise.all([
    Booking.find(filter).sort(sort).skip(skip).limit(limit).lean(),
    Booking.countDocuments(filter),
  ]);

  res.status(200).json({
    message: 'Bookings fetched successfully',
    data: bookings.map(forGuest),
    pagination: buildPaginationMeta(total, page, limit),
  });
});

const getBookingById = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { userId } = req;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError('VALIDATION', 'invalid id');
  }
  const booking = await Booking.findById(id).populate('listingId', 'title imageUrls city');
  if (!booking) throw new NotFoundError('Booking not found');
  if (String(booking.guestId) !== String(userId)) {
    throw new ValidationError('FORBIDDEN', 'Not your booking');
  }
  res.status(200).json({ message: 'Booking fetched successfully', data: forGuest(booking) });
});

const bookingHistory = asyncHandler(async (req, res) => {
  const { userId } = req;
  const todayUtc = dayjs().utc().startOf('day').toDate();

  // Upcoming = check-in today or later. Cancelled ones stay listed (with
  // their refund) so the guest can see what happened to them.
  const upcoming = await Booking.find({
    guestId: userId,
    status: { $in: ['confirmed', 'cancelled', 'cancelled_by_admin'] },
    checkInDate: { $gte: todayUtc },
  })
    .populate({
      path: 'listingId',
      select: 'title imageUrls hostId',
      populate: { path: 'hostId', select: 'name phone' },
    })
    .sort({ checkInDate: 1, createdAt: 1 })
    .lean();

  // How to reach the host: only for confirmed bookings, never the host's
  // internal ids. A deleted host's released phone is not shown.
  for (const b of upcoming) {
    const host = b.listingId?.hostId;
    const phone = host?.phone && !String(host.phone).startsWith('deleted_') ? String(host.phone) : '';
    b.host = b.status === 'confirmed' && host ? { name: host.name || '', phone } : null;
    if (b.listingId) delete b.listingId.hostId;
  }

  const previous = await Booking.aggregate([
    {
      $match: {
        guestId: new mongoose.Types.ObjectId(userId),
        checkOutDate: { $lt: todayUtc },
        status: { $in: ['confirmed', 'completed', 'cancelled', 'cancelled_by_admin'] },
      },
    },
    {
      $lookup: {
        from: 'listings',
        localField: 'listingId',
        foreignField: '_id',
        as: 'listing',
      },
    },
    { $unwind: '$listing' },
    {
      $lookup: {
        from: 'feedbacks',
        let: { listingId: '$listing._id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$listing', '$$listingId'] },
                  { $eq: ['$user', new mongoose.Types.ObjectId(userId)] },
                ],
              },
            },
          },
          { $project: { rating: 1 } },
        ],
        as: 'userFeedback',
      },
    },
    {
      $addFields: {
        userRating: { $ifNull: [{ $arrayElemAt: ['$userFeedback.rating', 0] }, 'N/A'] },
      },
    },
    {
      $project: {
        _id: 1,
        checkInDate: 1,
        checkOutDate: 1,
        status: 1,
        amountPaise: 1,
        refundAmountPaise: 1,
        // Only the guest-side money and invoice numbers (forGuest trims further).
        'pricing.nights': 1,
        'pricing.nightlyPricePaise': 1,
        'pricing.subtotalPaise': 1,
        'pricing.stayGstRatePct': 1,
        'pricing.stayGstPaise': 1,
        'pricing.guestTotalPaise': 1,
        'invoices.stay': 1,
        'invoices.creditNotes': 1,
        listing: {
          _id: 1,
          title: 1,
          imageUrl: { $arrayElemAt: ['$listing.imageUrls', 0] },
        },
        userRating: 1,
      },
    },
  ]);

  res.status(200).json({
    message: 'Booking history fetched successfully',
    count: { upcomingCount: upcoming.length, previousCount: previous.length },
    // Only stays that happened can be reviewed (not cancelled ones).
    data: {
      upcoming: upcoming.map(forGuest),
      previous: previous.map((p) => ({ ...forGuest(p), canReview: ['confirmed', 'accepted', 'completed'].includes(p.status) })),
    },
  });
});

export {
  quoteBooking,
  createBookingOrder,
  verifyBookingPayment,
  cancelBookingByGuest,
  cancelPreview,
  getAllBookings,
  getBookingById,
  bookingHistory,
};
