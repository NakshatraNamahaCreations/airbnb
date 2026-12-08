/**
 * Tests for host earnings and payouts: a confirmed booking creates what the
 * host is owed, cancellations change it, and payouts pay each line once.
 *
 * Run:  npm test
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
const Payout = new FakeCollection();
const User = new FakeCollection();

const settings = {
  payout: { delayHoursAfterCheckIn: 24, checkInTimeIst: '12:00' },
  commission: { defaultPct: 10 },
  tax: {
    enabled: true, commissionGstPct: 18, tdsPct: 0.1, tcsPct: 0.5,
    stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: null, ratePct: 18 }],
  },
};

const razorpay = {
  refunds: [],
  async refundPayment({ amountPaise }) {
    const r = { id: `rfnd_${this.refunds.length + 1}`, amountPaise, status: 'processed' };
    this.refunds.push(r);
    return r;
  },
};

mock.module(url('../models/booking.model.js'), { exports: { default: Booking } });
mock.module(url('../models/bookingNight.model.js'), { exports: { default: BookingNight } });
mock.module(url('../models/payment.model.js'), { exports: { default: Payment } });
mock.module(url('../models/hostEarning.model.js'), { exports: { default: HostEarning } });
mock.module(url('../models/payout.model.js'), { exports: { default: Payout } });
mock.module(url('../models/user.model.js'), { exports: { default: User } });
mock.module(url('../services/razorpay.service.js'), { exports: { default: razorpay } });
mock.module(url('../services/settings.service.js'), { exports: { default: { get: async () => settings } } });
const Counter = new FakeCollection({ unique: [['key']] });
mock.module(url('../models/counter.model.js'), { exports: { default: Counter } });
mock.module(url('../utils/logger.js'), { exports: { apiLogger: { info() {}, warn() {}, error() {} } } });

const { default: earnings } = await import('../services/earnings.service.js');
const { default: lifecycle } = await import('../services/bookingLifecycle.service.js');
const { default: pricing } = await import('../services/pricing.service.js');

const DAY = 24 * 60 * 60 * 1000;
const utcDay = (offsetDays) => {
  const d = new Date(Date.now() + offsetDays * DAY);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

let seq = 0;
let host;

/** A host with a verified bank account. */
const newHost = (verified = true) => User.create({
  name: 'Host',
  hostProfile: { payoutDetails: { holderName: 'Asha Rao', accountLast4: '9012', ifsc: 'SBIN0001234', verified } },
});

/** A paid booking, confirmed: ₹2,000 × 2, host earns ₹3,524. */
const confirmedBooking = async ({ checkInOffset = 10, policy = 'moderate', hostId = host._id } = {}) => {
  seq += 1;
  const p = pricing.quote({ nightlyPricePaise: 200000, nights: 2, commissionPct: 10, hostGstRegistered: false, settings });
  const b = await Booking.create({
    listingId: oid(), guestId: oid(), hostId,
    checkInDate: utcDay(checkInOffset), checkOutDate: utcDay(checkInOffset + 2),
    status: 'pending_payment', amountPaise: p.guestTotalPaise, subtotalPaise: p.subtotalPaise,
    taxPaise: p.stayGstPaise, serviceFeePaise: 0, pricing: p, currency: 'INR',
    cancellationPolicy: policy, razorpayOrderId: `order_${seq}`,
  });
  const r = await lifecycle.confirmPaidBooking({ bookingId: b._id, razorpayOrderId: `order_${seq}`, razorpayPaymentId: `pay_${seq}` });
  assert.equal(r.outcome, 'confirmed');
  return Booking.findById(b._id);
};

const lines = () => HostEarning.docs;
const adminId = oid();

beforeEach(async () => {
  for (const c of [Booking, BookingNight, Payment, HostEarning, Payout, User, Counter]) c.reset();
  razorpay.refunds = [];
  host = await newHost();
});

/* --------------------------------- timing --------------------------------- */

test('an earning is payable 24 hours after the 12:00 India-time check-in', () => {
  const from = earnings.payableFromFor(new Date('2030-01-10T00:00:00Z'), settings);
  assert.equal(from.toISOString(), '2030-01-11T06:30:00.000Z'); // 10 Jan 12:00 IST = 06:30 UTC, +24h
});

/* ------------------------------ confirm & cancel --------------------------- */

test('confirming a booking records the host\'s share once', async () => {
  const b = await confirmedBooking();
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].amountPaise, 352400);
  assert.equal(lines()[0].status, 'open');
  assert.equal(String(lines()[0].hostId), String(host._id));

  await earnings.recordBookingEarning(b, settings); // a repeat (e.g. from the repair job) adds nothing
  assert.equal(lines().length, 1);
});

test('cancelling before payout changes the line: full refund voids it', async () => {
  const b = await confirmedBooking();
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId }); // moderate, 10 days out: full refund
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].amountPaise, 0);
  assert.equal(lines()[0].status, 'void');
});

test('cancelling before payout with a 50% refund halves what the host is owed', async () => {
  const b = await confirmedBooking({ policy: 'strict' });
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });
  assert.equal(lines()[0].amountPaise, 200000 - 20000 - 3600 - 200);
  assert.equal(lines()[0].status, 'open');
});

test('a refund after the host was paid becomes a deduction from their next payout', async () => {
  const b = await confirmedBooking({ checkInOffset: -2 }); // checked in yesterday: due now
  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  await earnings.markPaid({ payoutId: payout._id, adminId, reference: 'UTR123' });

  await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId, refundMode: 'full' });

  const adjustment = lines().find((l) => l.kind === 'adjustment');
  assert.equal(adjustment.amountPaise, -352400);
  assert.equal(adjustment.status, 'open');
  assert.equal(lines().find((l) => l.kind === 'booking').status, 'paid'); // the paid line is never edited
  assert.equal((await earnings.summaryFor(host._id)).duePaise, -352400);
});

test('an admin refund on the payment page after the stay reduces what the host is owed', async () => {
  const b = await confirmedBooking({ checkInOffset: -5 });
  await Booking.updateOne({ _id: b._id }, { $set: { status: 'completed' } });
  // ₹2,100 (half of what the guest paid) refunded outside any cancellation
  await lifecycle.recordRefundOnPayment({ razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_goodwill', amountPaise: 210000, status: 'processed' });

  await lifecycle.resettleAfterRefund(b._id);
  await lifecycle.resettleAfterRefund(b._id); // repeating changes nothing

  const after = await Booking.findById(b._id);
  assert.equal(after.refundAmountPaise, 210000);
  assert.equal(after.pricing.settlement.keptSubtotalPaise, 200000);
  assert.equal(lines().length, 1);
  assert.equal(lines()[0].amountPaise, 200000 - 20000 - 3600 - 200);
});

test('a goodwill refund the platform pays for leaves the host\'s earnings untouched', async () => {
  const b = await confirmedBooking({ checkInOffset: -5 });
  await lifecycle.recordRefundOnPayment({ razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_platform', amountPaise: 50000, status: 'processed' });
  await lifecycle.resettleAfterRefund(b._id, { platformBornePaise: 50000 });

  const after = await Booking.findById(b._id);
  assert.equal(after.refundAmountPaise, 50000);
  assert.equal(after.platformBorneRefundPaise, 50000);
  assert.equal(after.pricing.settlement.hostPayoutPaise, 352400);
  assert.equal(lines()[0].amountPaise, 352400);

  // A later cancellation with a full refund still settles the host at zero.
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId, refundMode: 'full' });
  const final = await Booking.findById(b._id);
  assert.equal(final.refundAmountPaise, 420000);
  assert.equal(final.pricing.settlement.keptSubtotalPaise, 47619); // the platform-paid ₹500 is not taken from the host (₹476.19 of room kept)
});

test('a refund made after the host was paid becomes a deduction, once', async () => {
  const b = await confirmedBooking({ checkInOffset: -5 });
  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  await earnings.markPaid({ payoutId: payout._id, adminId, reference: 'UTR5' });

  await lifecycle.recordRefundOnPayment({ razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_late', amountPaise: 210000, status: 'processed' });
  await lifecycle.resettleAfterRefund(b._id);
  await lifecycle.resettleAfterRefund(b._id);

  const adjustments = lines().filter((l) => l.kind === 'adjustment');
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].amountPaise, (200000 - 20000 - 3600 - 200) - 352400);
});

test('with tax on, a confirmed stay gets stay and commission invoice numbers, and a refund a credit note', async () => {
  const b = await confirmedBooking({ policy: 'strict' });
  const numbered = await Booking.findById(b._id);
  assert.match(numbered.invoices.stay, /^STY\d{4}-\d{6}$/);
  assert.match(numbered.invoices.commission, /^COM\d{4}-\d{6}$/);
  assert.ok(numbered.invoices.stay.length <= 16);

  await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });
  const notes = (await Booking.findById(b._id)).invoices.creditNotes;
  assert.equal(notes.length, 2); // one against each invoice, each with its own number
  const stay = notes.find((n) => n.for === 'stay');
  const commission = notes.find((n) => n.for === 'commission');
  assert.match(stay.number, /^CRN\d{4}-\d{6}$/);
  assert.notEqual(stay.number, commission.number);
  assert.deepEqual([stay.refundPaise, stay.taxablePaise, stay.gstPaise], [210000, 200000, 10000]);
  assert.deepEqual([commission.taxablePaise, commission.gstPaise], [20000, 3600]);
});

test('invoice numbers run on without gaps or repeats', async () => {
  const a = await confirmedBooking();
  const b = await confirmedBooking();
  const na = (await Booking.findById(a._id)).invoices.stay;
  const nb = (await Booking.findById(b._id)).invoices.stay;
  assert.equal(Number(nb.slice(-6)), Number(na.slice(-6)) + 1);
});

/* --------------------------------- payouts -------------------------------- */

test('a payout pays only what is due now and records the bank details used', async () => {
  await confirmedBooking({ checkInOffset: -2 }); // due
  await confirmedBooking({ checkInOffset: 5 });  // not yet

  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  assert.equal(payout.amountPaise, 352400);
  assert.equal(payout.lineCount, 1);
  assert.equal(payout.bank.accountLast4, '9012');
  assert.equal(payout.status, 'pending');

  const summary = await earnings.summaryFor(host._id);
  assert.equal(summary.inPayoutPaise, 352400);
  assert.equal(summary.upcomingPaise, 352400);
  assert.equal(summary.duePaise, 0);
});

test('two admins creating a payout at once pay each line only once', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  await confirmedBooking({ checkInOffset: -3 });

  const results = await Promise.allSettled([
    earnings.createPayout({ hostId: host._id, adminId }),
    earnings.createPayout({ hostId: host._id, adminId }),
  ]);
  const made = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const total = made.reduce((s, p) => s + p.amountPaise, 0);
  assert.equal(total, 2 * 352400);
  assert.equal(lines().filter((l) => l.status === 'in_payout').length, 2);
});

test('marking paid needs a bank reference and settles the lines', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  const payout = await earnings.createPayout({ hostId: host._id, adminId });

  await assert.rejects(earnings.markPaid({ payoutId: payout._id, adminId, reference: ' ' }), (e) => e.code === 'VALIDATION');
  const paid = await earnings.markPaid({ payoutId: payout._id, adminId, reference: 'UTR987' });
  assert.equal(paid.status, 'paid');
  assert.equal(paid.reference, 'UTR987');
  assert.equal((await earnings.summaryFor(host._id)).paidPaise, 352400);
  await assert.rejects(earnings.markPaid({ payoutId: payout._id, adminId, reference: 'again' }), (e) => e.code === 'NOT_PENDING');
});

test('cancelling a payout puts its lines back as due', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  await earnings.cancelPayout({ payoutId: payout._id, adminId, reason: 'wrong account' });

  assert.equal((await earnings.summaryFor(host._id)).duePaise, 352400);
  assert.equal(lines()[0].payoutId, undefined);
  const again = await earnings.createPayout({ hostId: host._id, adminId });
  assert.equal(again.amountPaise, 352400);
});

test('no payout without a verified bank account, or when nothing is due', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  const unverified = await newHost(false);
  await assert.rejects(earnings.createPayout({ hostId: unverified._id, adminId }), (e) => e.code === 'BANK_NOT_VERIFIED');

  const nothingDue = await newHost();
  await assert.rejects(earnings.createPayout({ hostId: nothingDue._id, adminId }), (e) => e.code === 'NOTHING_TO_PAY');
  assert.equal(Payout.docs.length, 0);
});

test('when refunds outweigh earnings, nothing is paid and the lines stay due', async () => {
  const b = await confirmedBooking({ checkInOffset: -2 });
  const first = await earnings.createPayout({ hostId: host._id, adminId });
  await earnings.markPaid({ payoutId: first._id, adminId, reference: 'UTR1' });
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'admin', adminId, refundMode: 'full' }); // -₹3,524

  await assert.rejects(earnings.createPayout({ hostId: host._id, adminId }), (e) => e.code === 'NOTHING_TO_PAY');
  assert.equal(lines().find((l) => l.kind === 'adjustment').status, 'open');
  assert.equal(Payout.docs.length, 1); // only the paid one
});

test('a payout stopped part-way leaves no payout with a wrong amount, and its lines come back', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  // The database goes away right after the lines are claimed.
  const realFind = HostEarning.find.bind(HostEarning);
  HostEarning.find = () => { throw new Error('connection lost'); };
  try {
    await assert.rejects(earnings.createPayout({ hostId: host._id, adminId }), /connection lost/);
  } finally {
    HostEarning.find = realFind;
  }
  assert.equal(Payout.docs.length, 0, 'no payout saved before its amount is known');
  assert.equal(lines()[0].status, 'in_payout');

  // Ten minutes on, the scheduled job gives the line back and it can be paid.
  assert.equal(await earnings.releaseOrphanedLines(new Date(Date.now() + 11 * 60 * 1000)), 1);
  assert.deepEqual(lines().map((l) => [l.status, l.payoutId]), [['open', undefined]]);
  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  assert.deepEqual([payout.amountPaise, payout.lineCount], [352400, 1]);
});

test('a payout whose save may have failed keeps its lines until the sweep knows', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  const realCreate = Payout.create.bind(Payout);
  // The payout is written, but the reply is lost.
  Payout.create = async (data) => { await realCreate(data); throw new Error('connection lost'); };
  try {
    await assert.rejects(earnings.createPayout({ hostId: host._id, adminId }), /connection lost/);
  } finally {
    Payout.create = realCreate;
  }
  // Its line stays with it, so it can't go into a second payout.
  assert.equal(await earnings.releaseOrphanedLines(new Date(Date.now() + 11 * 60 * 1000)), 0);
  assert.equal(Payout.docs.length, 1);
  assert.deepEqual([lines()[0].status, String(lines()[0].payoutId)], ['in_payout', String(Payout.docs[0]._id)]);
  await assert.rejects(earnings.createPayout({ hostId: host._id, adminId }), (e) => e.code === 'NOTHING_TO_PAY');
});

test('lines claimed by a payout that was never saved are given back after 10 minutes', async () => {
  await confirmedBooking({ checkInOffset: -2 });
  await confirmedBooking({ checkInOffset: -3 });
  const [stranded, recent] = lines();
  // The server stopped part-way: lines point at payout ids with no Payout.
  const oldId = mongoose.Types.ObjectId.createFromTime(Math.floor((Date.now() - 11 * 60 * 1000) / 1000));
  const newId = new mongoose.Types.ObjectId();
  await HostEarning.updateOne({ _id: stranded._id }, { $set: { status: 'in_payout', payoutId: oldId } });
  await HostEarning.updateOne({ _id: recent._id }, { $set: { status: 'in_payout', payoutId: newId } });
  // A real payout, old enough, keeps its line.
  await confirmedBooking({ checkInOffset: -4 });
  const kept = lines()[2];
  const real = await Payout.create({ _id: mongoose.Types.ObjectId.createFromTime(Math.floor((Date.now() - 60 * 60 * 1000) / 1000)), hostId: host._id, amountPaise: 352400, status: 'pending' });
  await HostEarning.updateOne({ _id: kept._id }, { $set: { status: 'in_payout', payoutId: real._id } });

  assert.equal(await earnings.releaseOrphanedLines(), 1);
  const byId = (id) => HostEarning.docs.find((l) => String(l._id) === String(id));
  assert.deepEqual([byId(stranded._id).status, byId(stranded._id).payoutId], ['open', undefined]);
  assert.equal(byId(recent._id).status, 'in_payout', 'a payout being created right now is left alone');
  assert.equal(byId(kept._id).status, 'in_payout');
});

test('cancelling a booking whose earlier refund failed sends that refund again with this one', async () => {
  const b = await confirmedBooking({ policy: 'strict' }); // 10 days out: 50% back on cancelling
  const { default: paymentRefunds } = await import('../services/paymentRefunds.service.js');
  // An admin refunded ₹500; Razorpay failed it.
  await lifecycle.recordRefundOnPayment({ razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_goodwill', amountPaise: 50000, status: 'processed' });
  await lifecycle.resettleAfterRefund(b._id);
  await paymentRefunds.applyRefund({ razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_goodwill', status: 'failed' });
  await lifecycle.resettleAfterRefund(b._id);
  let booking = await Booking.findById(b._id);
  assert.deepEqual([booking.refundAmountPaise, booking.refundOwedPaise, booking.refundStatus], [50000, 50000, 'failed']);

  const { refundPaise } = await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });
  assert.equal(razorpay.refunds.at(-1).amountPaise, refundPaise + 50000, 'the failed ₹500 goes with the cancellation refund');
  const p = await Payment.findOne({ razorpayPaymentId: b.razorpayPaymentId }).lean();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [refundPaise + 50000, 0]);
  booking = await Booking.findById(b._id);
  assert.deepEqual([booking.refundAmountPaise, booking.refundOwedPaise], [refundPaise + 50000, 0]);
});

test('the same refund settled twice at once (API and webhook) gives one deduction and one credit note', async () => {
  const b = await confirmedBooking({ checkInOffset: -2 });
  await Booking.updateOne({ _id: b._id }, { $set: { 'invoices.stay': 'STY-1', 'invoices.commission': 'COM-1' } });
  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  await earnings.markPaid({ payoutId: payout._id, adminId, reference: 'UTR1' });

  await lifecycle.recordRefundOnPayment({ razorpayPaymentId: b.razorpayPaymentId, refundId: 'rfnd_dash', amountPaise: 50000, status: 'processed' });
  await Promise.all([lifecycle.resettleAfterRefund(b._id), lifecycle.resettleAfterRefund(b._id)]);

  assert.equal(lines().filter((l) => l.kind === 'adjustment').length, 1, 'one deduction');
  const notes = (await Booking.findById(b._id)).invoices.creditNotes;
  assert.equal(notes.filter((n) => n.for === 'stay').length, 1, 'one stay credit note');
  assert.equal(notes.filter((n) => n.for === 'commission').length, 1, 'one commission credit note');
});

test('a settle lock left by a stopped server is taken over, and released after', async () => {
  const b = await confirmedBooking();
  await Booking.updateOne({ _id: b._id }, { $set: { settleLockUntil: new Date(Date.now() - 1000) } });
  await lifecycle.cancelBooking({ bookingId: b._id, by: 'guest', guestId: b.guestId });
  const after = await Booking.findById(b._id);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.settleLockUntil, undefined);
  assert.equal(lines()[0].status, 'void');
});

test('one host\'s payout never includes another host\'s earnings', async () => {
  const other = await newHost();
  await confirmedBooking({ checkInOffset: -2 });
  await confirmedBooking({ checkInOffset: -2, hostId: other._id });

  const payout = await earnings.createPayout({ hostId: host._id, adminId });
  assert.equal(payout.amountPaise, 352400);
  assert.equal((await earnings.summaryFor(other._id)).duePaise, 352400);
});
