/**
 * Money-safety tests for confirming and cancelling bookings.
 *
 * Run:  node --test --experimental-test-module-mocks test/
 *
 * The database and Razorpay are replaced with in-memory stand-ins (see
 * helpers/fakeDb.js), so these run anywhere and never touch real data or money.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { FakeCollection } from './helpers/fakeDb.js';

const url = (rel) => new URL(rel, import.meta.url).href;
const oid = () => new mongoose.Types.ObjectId();

const Booking = new FakeCollection({ unique: [['razorpayPaymentId']], defaults: { refundAmountPaise: 0 } });
const BookingNight = new FakeCollection({ unique: [['listingId', 'night']] });
const Payment = new FakeCollection({ unique: [['razorpayPaymentId']], defaults: { refundedAmount: 0, refunds: [] } });
const HostEarning = new FakeCollection({ unique: [{ keys: ['bookingId', 'kind'], where: { kind: 'booking' } }] });
const settings = { payout: { delayHoursAfterCheckIn: 24, checkInTimeIst: '12:00' } };

/** Stand-in for Razorpay: records refunds, can be told to fail. */
const razorpay = {
  refunds: [],
  failRefunds: false,
  async refundPayment({ paymentId, amountPaise }) {
    await new Promise((r) => setImmediate(r));
    if (this.failRefunds) throw new Error('gateway down');
    const refund = { id: `rfnd_${this.refunds.length + 1}`, paymentId, amountPaise, status: 'processed' };
    this.refunds.push(refund);
    return refund;
  },
};

const silentLogger = { info() {}, warn() {}, error() {} };

mock.module(url('../models/booking.model.js'), { exports: { default: Booking } });
mock.module(url('../models/bookingNight.model.js'), { exports: { default: BookingNight } });
mock.module(url('../models/payment.model.js'), { exports: { default: Payment } });
mock.module(url('../services/razorpay.service.js'), { exports: { default: razorpay } });
const Counter = new FakeCollection({ unique: [['key']] });
mock.module(url('../models/counter.model.js'), { exports: { default: Counter } });
mock.module(url('../utils/logger.js'), { exports: { apiLogger: silentLogger } });
mock.module(url('../models/hostEarning.model.js'), { exports: { default: HostEarning } });
mock.module(url('../models/payout.model.js'), { exports: { default: new FakeCollection() } });
mock.module(url('../models/user.model.js'), { exports: { default: new FakeCollection() } });
mock.module(url('../services/settings.service.js'), { exports: { default: { get: async () => settings } } });

const { default: lifecycle } = await import('../services/bookingLifecycle.service.js');
const { default: availability } = await import('../services/availability.service.js');

const DAY = 24 * 60 * 60 * 1000;
const day = (n) => new Date(Date.UTC(2030, 0, 1) + n * DAY);

let seq = 0;
/** A paid-for booking waiting to be confirmed: ₹4,000 room + ₹200 tax. */
const newBooking = async (over = {}) => {
  seq += 1;
  return Booking.create({
    listingId: over.listingId || oid(),
    guestId: oid(),
    checkInDate: day(10),
    checkOutDate: day(12),
    status: 'pending_payment',
    amountPaise: 420000,
    subtotalPaise: 400000,
    taxPaise: 20000,
    serviceFeePaise: 0,
    currency: 'INR',
    cancellationPolicy: 'moderate',
    razorpayOrderId: `order_${seq}`,
    ...over,
  });
};

const confirm = (b, paymentId) =>
  lifecycle.confirmPaidBooking({
    bookingId: b._id,
    razorpayOrderId: b.razorpayOrderId,
    razorpayPaymentId: paymentId,
  });

const reload = (b) => Booking.findById(b._id);
const refundedTotal = () => razorpay.refunds.reduce((sum, r) => sum + r.amountPaise, 0);

beforeEach(() => {
  Booking.reset();
  BookingNight.reset();
  Payment.reset();
  HostEarning.reset();
  razorpay.refunds = [];
  razorpay.failRefunds = false;
});

/* ------------------------------- confirming ------------------------------- */

test('a paid booking is confirmed, holds its nights and records the payment', async () => {
  const b = await newBooking();
  const result = await confirm(b, 'pay_1');

  assert.equal(result.outcome, 'confirmed');
  assert.equal((await reload(b)).status, 'confirmed');
  assert.equal(BookingNight.docs.length, 2); // nights of the 10th and 11th
  assert.equal(Payment.docs.length, 1);
  assert.equal(Payment.docs[0].amount, 420000);
  assert.equal(razorpay.refunds.length, 0);
});

test('two guests paying for the same nights at the same moment: one is confirmed, the other is refunded in full', async () => {
  const listingId = oid();
  const a = await newBooking({ listingId });
  const b = await newBooking({ listingId });

  const results = await Promise.all([confirm(a, 'pay_a'), confirm(b, 'pay_b')]);
  const outcomes = results.map((r) => r.outcome).sort();

  assert.deepEqual(outcomes, ['confirmed', 'dates_taken_refunded']);
  const statuses = [(await reload(a)).status, (await reload(b)).status].sort();
  assert.deepEqual(statuses, ['cancelled', 'confirmed']);
  assert.equal(razorpay.refunds.length, 1);
  assert.equal(razorpay.refunds[0].amountPaise, 420000);
  assert.equal(BookingNight.docs.length, 2);
});

test('partly overlapping dates also conflict', async () => {
  const listingId = oid();
  const a = await newBooking({ listingId, checkInDate: day(10), checkOutDate: day(13) });
  const b = await newBooking({ listingId, checkInDate: day(12), checkOutDate: day(14) });

  assert.equal((await confirm(a, 'pay_a')).outcome, 'confirmed');
  assert.equal((await confirm(b, 'pay_b')).outcome, 'dates_taken_refunded');
});

test('back-to-back stays do not conflict (check-out day equals next check-in day)', async () => {
  const listingId = oid();
  const a = await newBooking({ listingId, checkInDate: day(10), checkOutDate: day(12) });
  const b = await newBooking({ listingId, checkInDate: day(12), checkOutDate: day(14) });

  assert.equal((await confirm(a, 'pay_a')).outcome, 'confirmed');
  assert.equal((await confirm(b, 'pay_b')).outcome, 'confirmed');
  assert.equal(razorpay.refunds.length, 0);
});

test('the app and the webhook confirming the same payment together confirm it once', async () => {
  const b = await newBooking();
  const results = await Promise.all([confirm(b, 'pay_1'), confirm(b, 'pay_1')]);
  const outcomes = results.map((r) => r.outcome).sort();

  assert.deepEqual(outcomes, ['already_confirmed', 'confirmed']);
  assert.equal((await reload(b)).status, 'confirmed');
  assert.equal(Payment.docs.length, 1);
  assert.equal(razorpay.refunds.length, 0);
  assert.equal(BookingNight.docs.length, 2);
});

test('a payment that succeeds after a failed attempt or after the window closed still confirms', async () => {
  const failed = await newBooking({ status: 'failed' });
  const expired = await newBooking({ status: 'expired' });

  assert.equal((await confirm(failed, 'pay_f')).outcome, 'confirmed');
  assert.equal((await confirm(expired, 'pay_e')).outcome, 'confirmed');
});

test('a booking confirmed before night rows existed still blocks a new one', async () => {
  const listingId = oid();
  await newBooking({ listingId, status: 'confirmed', razorpayPaymentId: 'pay_old' }); // no night rows
  const b = await newBooking({ listingId });

  assert.equal((await confirm(b, 'pay_new')).outcome, 'dates_taken_refunded');
  assert.equal(refundedTotal(), 420000);
});

test('when the refund for taken dates fails, the booking is flagged for a manual refund', async () => {
  const listingId = oid();
  const a = await newBooking({ listingId });
  const b = await newBooking({ listingId });
  await confirm(a, 'pay_a');

  razorpay.failRefunds = true;
  const result = await confirm(b, 'pay_b');

  assert.equal(result.outcome, 'dates_taken_refund_failed');
  const after = await reload(b);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.refundStatus, 'failed');
});

test('a cancelled booking cannot be confirmed', async () => {
  const b = await newBooking({ status: 'cancelled' });
  assert.equal((await confirm(b, 'pay_1')).outcome, 'not_confirmable');
  assert.equal(BookingNight.docs.length, 0);
});

/* ------------------------------- cancelling ------------------------------- */

const confirmed = async (over = {}) => {
  const b = await newBooking(over);
  await confirm(b, `pay_${seq}`);
  return reload(b);
};

test('guest cancellation refunds per policy, once, and frees the nights', async () => {
  // moderate policy, far more than 5 days before check-in: full refund
  const b = await confirmed();
  const result = await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId, reason: 'plans changed' });

  assert.equal(result.refundPaise, 420000);
  const after = await reload(b);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.refundAmountPaise, 420000);
  assert.equal(after.refundStatus, 'initiated');
  assert.equal(razorpay.refunds.length, 1);
  assert.equal(BookingNight.docs.length, 0);
  assert.equal(Payment.docs[0].refundedAmount, 420000);
  assert.equal(Payment.docs[0].status, 'refunded');
});

test('a partial policy refund refunds room and tax in the same proportion', async () => {
  // strict policy, 7+ days out: 50%
  const b = await confirmed({ cancellationPolicy: 'strict' });
  const result = await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });

  assert.equal(result.refundPaise, 210000);
  assert.equal(Payment.docs[0].status, 'partially_refunded');
});

test('two cancel requests arriving together refund only once', async () => {
  const b = await confirmed();
  const args = { bookingId: b._id, by: 'guest', guestId: b.guestId };
  const results = await Promise.allSettled([lifecycle.cancelBooking(args), lifecycle.cancelBooking(args)]);

  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected');
  assert.equal(rejected.reason.code, 'NOT_CANCELABLE');
  assert.equal(razorpay.refunds.length, 1);
  assert.equal(refundedTotal(), 420000);
});

test('when Razorpay rejects the refund, the booking stays confirmed and keeps its nights', async () => {
  const b = await confirmed();
  razorpay.failRefunds = true;

  await assert.rejects(
    lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId }),
    (err) => err.code === 'REFUND_FAILED',
  );
  const after = await reload(b);
  assert.equal(after.status, 'confirmed');
  assert.equal(after.refundAmountPaise, 0);
  assert.equal(after.cancelledAt, undefined);
  assert.equal(BookingNight.docs.length, 2);

  // and it can be cancelled normally once the gateway is back
  razorpay.failRefunds = false;
  const retry = await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });
  assert.equal(retry.refundPaise, 420000);
});

test('a guest cannot cancel someone else\'s booking', async () => {
  const b = await confirmed();
  await assert.rejects(
    lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: oid() }),
    (err) => err.code === 'FORBIDDEN',
  );
  assert.equal((await reload(b)).status, 'confirmed');
  assert.equal(razorpay.refunds.length, 0);
});

test('admin cancellation refunds in full by default, whatever the policy', async () => {
  const b = await confirmed({ cancellationPolicy: 'strict' });
  const adminId = oid();
  const result = await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId, reason: 'host unavailable' });

  assert.equal(result.refundPaise, 420000);
  const after = await reload(b);
  assert.equal(after.status, 'cancelled_by_admin');
  assert.equal(String(after.cancelledByAdminId), String(adminId));
});

test('admin can cancel with the policy refund or with none', async () => {
  const byPolicy = await confirmed({ cancellationPolicy: 'strict' });
  const none = await confirmed();

  const a = await lifecycle.cancelBooking({ bookingId: byPolicy._id, by: 'admin', adminId: oid(), refundMode: 'policy' });
  const b = await lifecycle.cancelBooking({ bookingId: none._id, by: 'admin', adminId: oid(), refundMode: 'none' });

  assert.equal(a.refundPaise, 210000);
  assert.equal(b.refundPaise, 0);
  assert.equal(razorpay.refunds.length, 1);
});

test('admin cancelling an unpaid booking moves no money', async () => {
  const b = await newBooking();
  const result = await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId: oid() });

  assert.equal(result.refundPaise, 0);
  assert.equal((await reload(b)).status, 'cancelled_by_admin');
  assert.equal(razorpay.refunds.length, 0);
});

test('a refund never exceeds what is left after an earlier partial refund', async () => {
  const b = await confirmed();
  await Booking.updateOne({ _id: b._id }, { $set: { refundAmountPaise: 300000 } }); // admin already refunded ₹3,000

  const result = await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId: oid() });
  assert.equal(result.refundPaise, 120000);
  assert.equal((await reload(b)).refundAmountPaise, 420000);
});

test('after a cancellation the same nights can be booked again', async () => {
  const listingId = oid();
  const a = await confirmed({ listingId });
  await lifecycle.cancelBooking({ bookingId: a._id, by: 'guest', guestId: a.guestId });

  const b = await newBooking({ listingId });
  assert.equal((await confirm(b, 'pay_again')).outcome, 'confirmed');
});

test('a completed booking cannot be cancelled', async () => {
  const b = await newBooking({ status: 'completed' });
  await assert.rejects(
    lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId: oid() }),
    (err) => err.code === 'NOT_CANCELABLE',
  );
});

/* ------------------------------- settlement ------------------------------- */

/** A booking with a stored breakdown: ₹2,000 × 2, 5% GST, 10% commission, unregistered host. */
const priced = async (over = {}) => {
  const { default: pricing } = await import('../services/pricing.service.js');
  const p = pricing.quote({
    nightlyPricePaise: 200000, nights: 2, commissionPct: 10, hostGstRegistered: false,
    settings: {
      commission: { defaultPct: 10 },
      tax: { enabled: true, commissionGstPct: 18, tdsPct: 0.1, tcsPct: 0.5,
        stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: null, ratePct: 18 }] },
    },
  });
  return confirmed({ pricing: p, ...over });
};

test('a guest cancelling with a 50% refund leaves the host half, with commission recomputed', async () => {
  const b = await priced({ cancellationPolicy: 'strict' });
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });

  const s = (await reload(b)).pricing.settlement;
  assert.equal(s.keptSubtotalPaise, 200000);
  assert.equal(s.commissionPaise, 20000);
  assert.equal(s.commissionGstPaise, 3600);
  assert.equal(s.tdsPaise, 200);
  assert.equal(s.hostPayoutPaise, 200000 - 20000 - 3600 - 200);
  assert.ok(s.settledAt instanceof Date);
});

test('a full refund settles the host at zero', async () => {
  const b = await priced();
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId: oid() });
  assert.equal((await reload(b)).pricing.settlement.hostPayoutPaise, 0);
});

test('an admin cancelling with no refund leaves the host their full share', async () => {
  const b = await priced();
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId: oid(), refundMode: 'none' });
  assert.equal((await reload(b)).pricing.settlement.hostPayoutPaise, b.pricing.hostPayoutPaise);
});

test('a failed refund leaves no settlement behind', async () => {
  const b = await priced();
  razorpay.failRefunds = true;
  await assert.rejects(lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId }));
  assert.equal((await reload(b)).pricing.settlement, undefined);
});

test('a guest refunded because the dates were taken settles the host at zero', async () => {
  const listingId = oid();
  const first = await priced({ listingId });
  const second = await newBooking({ listingId, pricing: first.pricing });

  assert.equal((await confirm(second, 'pay_late')).outcome, 'dates_taken_refunded');
  assert.equal((await reload(second)).pricing.settlement.hostPayoutPaise, 0);
});

/* --------------------------------- helpers -------------------------------- */

test('recording the same refund twice counts it once', async () => {
  const b = await confirmed();
  const args = { razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_x', amountPaise: 1000, status: 'processed' };

  assert.equal(await lifecycle.recordRefundOnPayment(args), true);
  assert.equal(await lifecycle.recordRefundOnPayment(args), false);
  assert.equal(Payment.docs[0].refundedAmount, 1000);
  assert.equal(Payment.docs[0].refunds.length, 1);
});

test('nights run from check-in day up to, not including, check-out day', () => {
  const nights = availability.nightsOf(day(10), day(13));
  assert.deepEqual(nights.map((n) => n.toISOString().slice(0, 10)), ['2030-01-11', '2030-01-12', '2030-01-13']);
});

test('backfill gives old confirmed bookings their night rows and reports overlaps', async () => {
  const listingId = oid();
  const far = { checkInDate: new Date(Date.now() + 30 * DAY), checkOutDate: new Date(Date.now() + 32 * DAY) };
  await newBooking({ listingId, status: 'confirmed', razorpayPaymentId: 'p1', ...far });
  await newBooking({ listingId, status: 'confirmed', razorpayPaymentId: 'p2', ...far }); // already double-booked
  await newBooking({ status: 'confirmed', razorpayPaymentId: 'p3', ...far });

  const first = await availability.backfillNights();
  assert.equal(first.checked, 3);
  assert.equal(first.conflicts, 1);
  assert.equal(BookingNight.docs.length, 4);

  const second = await availability.backfillNights(); // running again changes nothing
  assert.equal(BookingNight.docs.length, 4);
  assert.equal(second.conflicts, 1);
});
