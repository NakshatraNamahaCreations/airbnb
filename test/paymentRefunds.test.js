/**
 * Tests for the refunds on a Payment record (services/paymentRefunds.service.js):
 * a refund is counted once however many times it is reported, a failed one
 * comes off what was refunded and is owed until a later refund replaces it.
 *
 * Run:  npm test
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { FakeCollection } from './helpers/fakeDb.js';

const url = (rel) => new URL(rel, import.meta.url).href;

const Payment = new FakeCollection({ unique: [['razorpayPaymentId']], defaults: { refundedAmount: 0, refunds: [] } });
mock.module(url('../models/payment.model.js'), { exports: { default: Payment } });

const { default: refunds } = await import('../services/paymentRefunds.service.js');

const PAY = 'pay_1';
const at = (min) => new Date(Date.UTC(2030, 0, 1, 10, min));
const payment = () => Payment.findOne({ razorpayPaymentId: PAY }).lean();

beforeEach(async () => {
  Payment.reset();
  await Payment.create({ userId: new mongoose.Types.ObjectId(), amount: 100000, status: 'captured', razorpayPaymentId: PAY });
});

test('the same refund reported by the API and the webhook at once is counted once', async () => {
  const one = { razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 40000, status: 'pending', at: at(0) };
  const results = await Promise.all([refunds.applyRefund(one), refunds.applyRefund({ ...one, status: 'processed' })]);
  assert.equal(results.filter((r) => r.isNew).length, 1);
  const p = await payment();
  assert.deepEqual([p.refundedAmount, p.refunds.length, p.status], [40000, 1, 'partially_refunded']);
});

test('a failed refund comes off what was refunded once, even when reported twice at once', async () => {
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 100000, status: 'processed', at: at(0) });
  assert.equal((await payment()).status, 'refunded');

  const failed = { razorpayPaymentId: PAY, refundId: 'rfnd_1', status: 'failed', at: at(5) };
  const results = await Promise.all([refunds.applyRefund(failed), refunds.applyRefund(failed)]);
  assert.equal(results.filter((r) => r.failedNow).length, 1);
  const p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status], [0, 100000, 'captured']);
  assert.equal(refunds.bookingRefundStatus(p), 'failed');
  assert.equal(refunds.intendedRefundPaise(p), 100000, 'still owed to the payer');
});

test('a refund that comes back from failed is counted again', async () => {
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 30000, status: 'failed', at: at(0) });
  let p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [0, 30000]);
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', status: 'processed', at: at(1) });
  p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status], [30000, 0, 'partially_refunded']);
});

test('a refund sent after a failure replaces it; one sent before it doesn\'t', async () => {
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_early', amountPaise: 10000, status: 'processed', at: at(0) });
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 30000, status: 'pending', at: at(1) });
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', status: 'failed', at: at(10) });
  let p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [10000, 30000], 'the earlier refund doesn\'t pay what failed later');

  // Part sent again, then the rest.
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_2', amountPaise: 20000, status: 'processed', at: at(20) });
  p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [30000, 10000]);
  assert.equal(refunds.bookingRefundStatus(p), 'failed');
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_3', amountPaise: 10000, status: 'processed', at: at(21) });
  p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status], [40000, 0, 'partially_refunded']);
  assert.equal(refunds.bookingRefundStatus(p), 'processed');
  assert.equal(refunds.latestRefundId(p), 'rfnd_3');
  assert.equal(refunds.intendedRefundPaise(p), 40000);
});

test('an older refund whose event is handled late (a retry) is not taken for a re-send', async () => {
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 30000, status: 'failed', at: at(10), createdAt: at(5) });
  // Razorpay made rfnd_old before rfnd_1; we only hear of it now.
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_old', amountPaise: 30000, status: 'processed', at: at(30), createdAt: at(2) });
  const p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [30000, 30000]);
});

test('a refund Razorpay refused to start is owed like a failed one', async () => {
  await refunds.addUnsentRefund({ razorpayPaymentId: PAY, amountPaise: 100000, reason: 'dates_unavailable', at: at(0) });
  let p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status], [0, 100000, 'captured']);
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 100000, status: 'processed', at: at(5) });
  p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status], [100000, 0, 'refunded']);
});

test('an owed refund paid outside Razorpay counts as returned, once, and never above what is owed', async () => {
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 30000, status: 'pending', at: at(0) });
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', status: 'failed', at: at(5) });

  await assert.rejects(refunds.addOutsideRefund({ razorpayPaymentId: PAY, amountPaise: 30001, reference: 'UTR1', at: at(10) }), (e) => e.code === 'OVER_OWED' && e.owedPaise === 30000);
  // Two admins record it at once: only one gets through.
  const results = await Promise.allSettled([
    refunds.addOutsideRefund({ razorpayPaymentId: PAY, reference: 'UTR1', reason: 'bank transfer', at: at(10) }),
    refunds.addOutsideRefund({ razorpayPaymentId: PAY, reference: 'UTR2', reason: 'bank transfer', at: at(10) }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status], [30000, 0, 'partially_refunded']);
  assert.equal(p.refunds.filter((r) => r.status === refunds.OUTSIDE).length, 1);
  assert.equal(refunds.bookingRefundStatus(p), 'processed');
  assert.equal(refunds.intendedRefundPaise(p), 30000);
});

test('part of an owed refund paid outside leaves the rest owed', async () => {
  await refunds.applyRefund({ razorpayPaymentId: PAY, refundId: 'rfnd_1', amountPaise: 30000, status: 'failed', at: at(0) });
  const out = await refunds.addOutsideRefund({ razorpayPaymentId: PAY, amountPaise: 10000, reference: 'UTR1', at: at(5) });
  assert.equal(out.paidPaise, 10000);
  const p = await payment();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [10000, 20000]);
  assert.equal(refunds.bookingRefundStatus(p), 'failed');
});

test('a payment we have no record of is left alone', async () => {
  assert.equal(await refunds.applyRefund({ razorpayPaymentId: 'pay_unknown', refundId: 'r', amountPaise: 1, status: 'processed' }), null);
});
