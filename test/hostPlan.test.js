/**
 * Tests for the host plan: price, activation, renewal, grants, and how the
 * host's access date reaches their listings.
 *
 * Run:  npm test
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { FakeCollection } from './helpers/fakeDb.js';

const url = (rel) => new URL(rel, import.meta.url).href;
const oid = () => new mongoose.Types.ObjectId();

const Subscription = new FakeCollection({ unique: [['razorpayPaymentId']] });
const Payment = new FakeCollection({ unique: [['razorpayPaymentId']], defaults: { refundedAmount: 0, refunds: [] } });
const User = new FakeCollection();
const Listing = new FakeCollection();

mock.module(url('../models/subscription.model.js'), { exports: { default: Subscription } });
mock.module(url('../models/payment.model.js'), { exports: { default: Payment } });
mock.module(url('../models/user.model.js'), { exports: { default: User } });
const Counter = new FakeCollection({ unique: [['key']] });
mock.module(url('../models/counter.model.js'), { exports: { default: Counter } });
mock.module(url('../models/listing.model.js'), { exports: { default: Listing } });

const { default: hostPlan } = await import('../services/hostPlan.service.js');
const { default: settingsService } = await import('../services/settings.service.js');

const DAY = 24 * 60 * 60 * 1000;

const settings = (over = {}) => ({
  hostPlan: { name: 'Host plan', pricePaise: 9900, durationCount: 1, durationUnit: 'year', required: true, renewWindowDays: 30, ...over.hostPlan },
  tax: { enabled: true, subscriptionGstPct: 18, ...over.tax },
  commission: { defaultPct: 10, minPct: 0, maxPct: 50 },
  business: { gstin: '29ABCDE1234F1Z5', ...over.business },
});

let seq = 0;
/** A host with two listings and an unpaid order for the plan as quoted. */
const setup = async (s = settings()) => {
  seq += 1;
  const user = await User.create({ name: 'Host', roles: ['host'], hostProfile: {} });
  await Listing.create({ hostId: user._id, title: 'A', status: 'active' });
  await Listing.create({ hostId: user._id, title: 'B', status: 'active' });
  const plan = hostPlan.quote(s);
  const intent = await Subscription.create({
    userId: user._id,
    plan: plan.id,
    planOptionId: plan.planId,
    planName: plan.name,
    status: 'pending_payment',
    amountPaise: plan.amountPaise,
    basePaise: plan.basePaise,
    gstPaise: plan.gstPaise,
    gstRatePct: plan.gstRatePct,
    durationCount: plan.durationCount,
    durationUnit: plan.durationUnit,
    currency: 'INR',
    source: 'razorpay',
    razorpayOrderId: `order_${seq}`,
  });
  return { user, intent, plan };
};

const pay = (intent, paymentId) =>
  hostPlan.activatePaid({ subscriptionId: intent._id, razorpayOrderId: intent.razorpayOrderId, razorpayPaymentId: paymentId });

const listingsOf = (user) => Listing.docs.filter((l) => String(l.hostId) === String(user._id));
const daysFromNow = (date) => Math.round((new Date(date).getTime() - Date.now()) / DAY);

beforeEach(() => {
  Subscription.reset(); Payment.reset(); User.reset(); Listing.reset();
});

/* ---------------------------------- price --------------------------------- */

test('₹99 plus 18% GST is ₹116.82', () => {
  const plan = hostPlan.quote(settings());
  assert.equal(plan.basePaise, 9900);
  assert.equal(plan.gstPaise, 1782);
  assert.equal(plan.amountPaise, 11682);
  assert.equal(plan.gstRatePct, 18);
});

test('with tax switched off the plan costs exactly its base price', () => {
  const plan = hostPlan.quote(settings({ tax: { enabled: false } }));
  assert.equal(plan.gstPaise, 0);
  assert.equal(plan.gstRatePct, 0);
  assert.equal(plan.amountPaise, 9900);
});

test('GST is rounded to a whole paisa', () => {
  const plan = hostPlan.quote(settings({ hostPlan: { pricePaise: 9999 } }));
  assert.equal(plan.gstPaise, 1800); // 1799.82 rounds to 1800
  assert.ok(Number.isInteger(plan.amountPaise));
});

/* -------------------------------- activation ------------------------------ */

test('paying activates the plan for a year and makes the host\'s listings visible', async () => {
  const { user, intent } = await setup();
  const result = await pay(intent, 'pay_1');

  assert.equal(result.outcome, 'activated');
  const days = daysFromNow(result.subscription.activeUntil);
  assert.ok(days === 365 || days === 366, `expected about a year, got ${days} days`);

  const storedUser = User.docs[0];
  assert.equal(storedUser.hostProfile.subscriptionActiveUntil.getTime(), result.subscription.activeUntil.getTime());
  for (const l of listingsOf(user)) {
    assert.equal(l.hostSubActiveUntil.getTime(), result.subscription.activeUntil.getTime());
  }
  assert.equal(Payment.docs.length, 1);
  assert.equal(Payment.docs[0].amount, 11682);
  assert.equal(Payment.docs[0].meta.kind, 'subscription');
  assert.match(result.subscription.invoiceNumber, /^SUB\d{4}-\d{6}$/);
});

test('no invoice number when no GST was charged', async () => {
  const { intent } = await setup(settings({ tax: { enabled: false } }));
  const result = await pay(intent, 'pay_free_tax');
  assert.equal(result.subscription.invoiceNumber, undefined);
});

test('the app and the webhook activating the same payment together activate it once', async () => {
  const { intent } = await setup();
  const results = await Promise.all([pay(intent, 'pay_1'), pay(intent, 'pay_1')]);

  assert.deepEqual(results.map((r) => r.outcome).sort(), ['activated', 'already_active']);
  assert.equal(Subscription.docs.filter((s) => s.status === 'active').length, 1);
  assert.equal(Payment.docs.length, 1);
});

test('the plan length comes from the order, not from today\'s settings', async () => {
  // Ordered when the plan was 6 months; an admin later changes it to a year.
  const { intent } = await setup(settings({ hostPlan: { durationCount: 6, durationUnit: 'month' } }));
  const result = await pay(intent, 'pay_1');

  const days = daysFromNow(result.subscription.activeUntil);
  assert.ok(days >= 181 && days <= 184, `expected about six months, got ${days} days`);
});

test('a payment that lands after the order expired or after a failed attempt still activates', async () => {
  const a = await setup();
  await Subscription.updateOne({ _id: a.intent._id }, { $set: { status: 'expired' } });
  assert.equal((await pay(a.intent, 'pay_a')).outcome, 'activated');

  const b = await setup();
  await Subscription.updateOne({ _id: b.intent._id }, { $set: { status: 'failed' } });
  assert.equal((await pay(b.intent, 'pay_b')).outcome, 'activated');
});

test('renewing early adds a full term after the current end, losing no days', async () => {
  const { user, intent, plan } = await setup();
  const first = await pay(intent, 'pay_1');

  const renewal = await Subscription.create({
    userId: user._id, plan: plan.id, status: 'pending_payment', amountPaise: plan.amountPaise,
    durationCount: 1, durationUnit: 'year', currency: 'INR', source: 'razorpay', razorpayOrderId: 'order_renew',
  });
  const second = await pay(renewal, 'pay_2');

  assert.equal(second.subscription.activeFrom.getTime(), first.subscription.activeUntil.getTime());
  const days = daysFromNow(second.subscription.activeUntil);
  assert.ok(days >= 730 && days <= 731, `expected about two years, got ${days} days`);
  assert.equal(User.docs[0].hostProfile.subscriptionActiveUntil.getTime(), second.subscription.activeUntil.getTime());
});

/* --------------------------------- status --------------------------------- */

test('status: none, then active (renewal closed), then renewable near the end, then expired', async () => {
  const s = settings();
  const { user, intent } = await setup(s);

  assert.equal((await hostPlan.statusFor(user._id, s)).status, 'none');

  const { subscription } = await pay(intent, 'pay_1');
  const active = await hostPlan.statusFor(user._id, s);
  assert.equal(active.status, 'active');
  assert.equal(active.canRenew, false);

  const nearEnd = new Date(subscription.activeUntil.getTime() - 10 * DAY);
  assert.equal((await hostPlan.statusFor(user._id, s, nearEnd)).canRenew, true);

  const after = new Date(subscription.activeUntil.getTime() + DAY);
  const expired = await hostPlan.statusFor(user._id, s, after);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.canRenew, true);
});

/* ----------------------------- grants and revoke -------------------------- */

test('an admin grant gives free access and never edits a paid row', async () => {
  const { user, intent } = await setup();
  const paid = await pay(intent, 'pay_1');
  const paidUntil = paid.subscription.activeUntil.getTime();

  const { activeUntil } = await hostPlan.grant({ userId: user._id, adminId: oid(), durationDays: 30, reason: 'launch offer' });

  const paidRow = Subscription.docs.find((r) => r.razorpayPaymentId === 'pay_1');
  assert.equal(paidRow.activeUntil.getTime(), paidUntil);          // untouched
  assert.equal(paidRow.grantedByAdminId, undefined);
  assert.equal(activeUntil.getTime(), paidUntil + 30 * DAY);       // added after it
  const grantRow = Subscription.docs.find((r) => r.source === 'admin_grant');
  assert.equal(grantRow.amountPaise, 0);
  assert.equal(listingsOf(user)[0].hostSubActiveUntil.getTime(), paidUntil + 30 * DAY);
});

test('a grant to a host with no plan starts today', async () => {
  const user = await User.create({ name: 'New host', hostProfile: {} });
  const { activeUntil } = await hostPlan.grant({ userId: user._id, adminId: oid(), durationDays: 7 });
  assert.equal(daysFromNow(activeUntil), 7);
});

test('revoking ends access now and hides the listings', async () => {
  const { user, intent } = await setup();
  await pay(intent, 'pay_1');

  const { revoked } = await hostPlan.revoke({ userId: user._id });

  assert.equal(revoked, 1);
  assert.equal(await hostPlan.accessUntil(user._id), null);
  assert.equal(User.docs[0].hostProfile.subscriptionActiveUntil, undefined);
  for (const l of listingsOf(user)) assert.equal(l.hostSubActiveUntil, undefined);
});

test('one host\'s plan never touches another host\'s listings', async () => {
  const a = await setup();
  const b = await setup();
  await pay(a.intent, 'pay_a');

  for (const l of listingsOf(b.user)) assert.equal(l.hostSubActiveUntil, undefined);
  assert.equal(await hostPlan.accessUntil(b.user._id), null);
});

/* --------------------------------- refunds -------------------------------- */

const renewal = async (user, plan) => Subscription.create({
  userId: user._id, plan: plan.id, status: 'pending_payment', amountPaise: plan.amountPaise,
  basePaise: plan.basePaise, gstPaise: plan.gstPaise, gstRatePct: plan.gstRatePct,
  durationCount: 1, durationUnit: 'year', currency: 'INR', source: 'razorpay', razorpayOrderId: `order_r${Date.now()}`,
});

test('a full refund of the current plan ends access now, hides listings, and issues a credit note', async () => {
  const { user, intent } = await setup();
  const { subscription } = await pay(intent, 'pay_1');

  const r = await hostPlan.applyRefund({ subscriptionId: subscription._id, totalRefundedPaise: 11682 });

  assert.equal(r.cancelled, true);
  assert.equal(r.subscription.status, 'cancelled');
  assert.equal(await hostPlan.accessUntil(user._id), null);
  for (const l of listingsOf(user)) assert.equal(l.hostSubActiveUntil, undefined);
  assert.equal(r.subscription.creditNotes.length, 1);
  assert.match(r.subscription.creditNotes[0].number, /^CRN\d{4}-\d{6}$/);
  assert.deepEqual([r.subscription.creditNotes[0].taxablePaise, r.subscription.creditNotes[0].gstPaise], [9900, 1782]);
});

test('refunding the current period pulls a queued renewal forward, so no paid day is lost', async () => {
  const { user, intent, plan } = await setup();
  const first = await pay(intent, 'pay_1');
  const second = await pay(await renewal(user, plan), 'pay_2');
  const yearMs = second.subscription.activeUntil.getTime() - second.subscription.activeFrom.getTime();

  await hostPlan.applyRefund({ subscriptionId: first.subscription._id, totalRefundedPaise: 11682 });

  const until = await hostPlan.accessUntil(user._id);
  const daysLeft = (until.getTime() - Date.now()) / DAY;
  assert.ok(Math.abs(daysLeft - yearMs / DAY) < 0.01, `expected one year left, got ${daysLeft} days`);
  const moved = Subscription.docs.find((s) => s.razorpayPaymentId === 'pay_2');
  assert.ok(Math.abs(moved.activeFrom.getTime() - Date.now()) < 5000);
});

test('refunding a queued renewal removes just that year', async () => {
  const { user, intent, plan } = await setup();
  const first = await pay(intent, 'pay_1');
  const second = await pay(await renewal(user, plan), 'pay_2');

  await hostPlan.applyRefund({ subscriptionId: second.subscription._id, totalRefundedPaise: 11682 });

  assert.equal((await hostPlan.accessUntil(user._id)).getTime(), first.subscription.activeUntil.getTime());
});

test('a partial refund keeps the plan active, with a credit note for the refunded part', async () => {
  const { user, intent } = await setup();
  const { subscription } = await pay(intent, 'pay_1');

  const r = await hostPlan.applyRefund({ subscriptionId: subscription._id, totalRefundedPaise: 5841 });

  assert.equal(r.cancelled, false);
  assert.equal(r.subscription.status, 'active');
  assert.ok(await hostPlan.accessUntil(user._id));
  assert.deepEqual([r.subscription.creditNotes[0].refundPaise, r.subscription.creditNotes[0].taxablePaise, r.subscription.creditNotes[0].gstPaise], [5841, 4950, 891]);
});

test('the same refund applied twice changes nothing more', async () => {
  const { intent } = await setup();
  const { subscription } = await pay(intent, 'pay_1');
  await hostPlan.applyRefund({ subscriptionId: subscription._id, totalRefundedPaise: 5841 });
  await hostPlan.applyRefund({ subscriptionId: subscription._id, totalRefundedPaise: 5841 });
  const row = Subscription.docs.find((s) => String(s._id) === String(subscription._id));
  assert.equal(row.creditNotes.length, 1);
  assert.equal(row.refundedPaise, 5841);
});

test('a refund of a plan bought while tax was off gives no credit note', async () => {
  const { intent } = await setup(settings({ tax: { enabled: false } }));
  const { subscription } = await pay(intent, 'pay_1');
  const r = await hostPlan.applyRefund({ subscriptionId: subscription._id, totalRefundedPaise: 9900 });
  assert.equal(r.cancelled, true);
  assert.equal((r.subscription.creditNotes || []).length, 0);
});

/* ------------------------------ settings rules ---------------------------- */

const current = settings({ tax: { enabled: false }, business: { gstin: '' } });
const invalid = (patch, base = current) =>
  assert.throws(() => settingsService.validatePatch(patch, base), (err) => err.code === 'INVALID_SETTINGS');

const plan = (over = {}) => ({ name: 'Yearly', pricePaise: 9900, durationCount: 1, durationUnit: 'year', ...over });

test('settings: the plan list replaces the saved one; the old plan keeps its id, new plans get one', () => {
  const set = settingsService.validatePatch({ hostPlan: { plans: [
    plan({ id: 'standard', name: ' Yearly ', recommended: true }),
    plan({ name: 'Quarterly', pricePaise: 3900, durationCount: 3, durationUnit: 'month', description: 'Try hosting' }),
  ] } }, current);
  const plans = set['hostPlan.plans'];
  assert.equal(plans.length, 2);
  assert.equal(plans[0].id, 'standard');
  assert.equal(plans[0].name, 'Yearly');
  assert.equal(plans[0].recommended, true);
  assert.match(plans[1].id, /^[0-9a-f]{24}$/);
  assert.deepEqual({ ...plans[1], id: 'x' }, {
    id: 'x', name: 'Quarterly', description: 'Try hosting', pricePaise: 3900, durationCount: 3, durationUnit: 'month', onSale: true, recommended: false,
  });
});

test('settings: bad plans are rejected', () => {
  const one = (over) => invalid({ hostPlan: { plans: [plan(over)] } });
  one({ pricePaise: 0 });
  one({ pricePaise: 99.5 });
  one({ pricePaise: '9900' });
  one({ durationCount: 0 });
  one({ durationUnit: 'week' });
  one({ name: '  ' });
  one({ id: 'not-a-saved-plan' });
  invalid({ hostPlan: { plans: [] } });
  invalid({ hostPlan: { plans: 'yearly' } });
  invalid({ hostPlan: { plans: Array.from({ length: 9 }, (_, i) => plan({ name: `P${i}` })) } });
  invalid({ hostPlan: { plans: [plan(), plan({ name: 'yearly' })] } });                          // same name
  invalid({ hostPlan: { plans: [plan({ recommended: true }), plan({ name: 'B', recommended: true })] } });
  invalid({ hostPlan: { plans: [plan({ recommended: true, onSale: false }), plan({ name: 'B' })] } });
  invalid({ hostPlan: { plans: [plan({ id: 'standard' }), plan({ id: 'standard', name: 'B' })] } }); // same id twice
});

test('settings: while the plan is required, at least one plan stays on sale', () => {
  const saved = process.env.FIELD_ENCRYPTION_KEY;
  process.env.FIELD_ENCRYPTION_KEY = 'a'.repeat(64);
  try {
    const optional = settings({ hostPlan: { required: false } });
    const offSale = [plan({ onSale: false })];
    invalid({ hostPlan: { required: true, plans: offSale } }, optional);
    invalid({ hostPlan: { plans: offSale } }, settings());               // already required
    const notRequired = settingsService.validatePatch({ hostPlan: { plans: offSale } }, optional);
    assert.equal(notRequired['hostPlan.plans'][0].onSale, false);
    invalid({ hostPlan: { required: true } }, settings({ hostPlan: { required: false, plans: [plan({ id: 'a', onSale: false })] } }));
  } finally {
    if (saved === undefined) delete process.env.FIELD_ENCRYPTION_KEY; else process.env.FIELD_ENCRYPTION_KEY = saved;
  }
});

/* ------------------------------- several plans ----------------------------- */

const multi = (over = {}) => settings({ hostPlan: { plans: [
  { id: 'year', name: 'Yearly', description: '', pricePaise: 9900, durationCount: 1, durationUnit: 'year', onSale: true, recommended: false },
  { id: 'quarter', name: 'Quarterly', description: '', pricePaise: 3900, durationCount: 3, durationUnit: 'month', onSale: true, recommended: true },
  { id: 'old', name: 'Old monthly', description: '', pricePaise: 1500, durationCount: 1, durationUnit: 'month', onSale: false, recommended: false },
], ...over } });

test('settings saved before plans became a list give one plan at the same price', () => {
  const quotes = hostPlan.quotes(settings({ hostPlan: { name: 'Host plan', pricePaise: 19900, durationCount: 2, durationUnit: 'year' } }));
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].planId, 'standard');
  assert.equal(quotes[0].name, 'Host plan');
  assert.equal(quotes[0].basePaise, 19900);
  assert.equal(quotes[0].durationCount, 2);
  assert.equal(quotes[0].durationUnit, 'year');
});

test('only plans on sale are offered, in order; the recommended one is the default', () => {
  const s = multi();
  assert.deepEqual(hostPlan.quotes(s).map((q) => q.planId), ['year', 'quarter']);
  assert.deepEqual(hostPlan.quotes(s, { includeOffSale: true }).map((q) => q.planId), ['year', 'quarter', 'old']);
  assert.equal(hostPlan.quote(s).planId, 'quarter');
  const q = hostPlan.quotes(s)[1];
  assert.equal(q.months, 3);
  assert.equal(q.amountPaise, 4602);         // ₹39 + 18%
  assert.equal(q.perMonthPaise, 1534);
});

test('a host can buy one plan and renew with another; refunding the first pulls the second forward', async () => {
  const s = multi();
  const { user, intent } = await setup(s);    // the default (quarterly)
  await pay(intent, 'pay_q');

  const yearly = hostPlan.quote(s, s.hostPlan.plans[0]);
  const renewal = await Subscription.create({
    userId: user._id, plan: 'host_plan', planOptionId: yearly.planId, planName: yearly.name, status: 'pending_payment',
    amountPaise: yearly.amountPaise, basePaise: yearly.basePaise, gstPaise: yearly.gstPaise, gstRatePct: yearly.gstRatePct,
    durationCount: 1, durationUnit: 'year', currency: 'INR', source: 'razorpay', razorpayOrderId: 'order_renew',
  });
  await pay(renewal, 'pay_y');
  const before = await hostPlan.accessUntil(user._id);
  assert.ok(daysFromNow(before) >= 360 + 89);

  let status = await hostPlan.statusFor(user._id, s);
  assert.equal(status.status, 'active');

  await hostPlan.applyRefund({ subscriptionId: intent._id, totalRefundedPaise: intent.amountPaise });
  const after = await hostPlan.accessUntil(user._id);
  assert.ok(Math.abs(daysFromNow(after) - 365) <= 1, `access should end ~1 year from now, got ${daysFromNow(after)} days`);
  status = await hostPlan.statusFor(user._id, s);
  assert.equal(status.planName, 'Yearly');
  assert.equal(status.planId, 'year');
});

test('settings: tax cannot be switched on without the company GSTIN', () => {
  invalid({ tax: { enabled: true } });
  const set = settingsService.validatePatch({ tax: { enabled: true }, business: { gstin: '29abcde1234f1z5' } }, current);
  assert.equal(set['tax.enabled'], true);
  assert.equal(set['business.gstin'], '29ABCDE1234F1Z5');
  assert.equal(set['business.stateCode'], '29');
});

test('settings: a malformed GSTIN, PAN or TAN is rejected', () => {
  invalid({ business: { gstin: '29ABCDE1234F1' } });
  invalid({ business: { pan: 'ABCDE12345' } });
  invalid({ business: { tan: '12345ABCDE' } });
});

test('settings: commission must sit inside its own limits', () => {
  invalid({ commission: { defaultPct: 60 } });                 // above the 50% cap
  invalid({ commission: { minPct: 20, maxPct: 10 } });
  invalid({ commission: { defaultPct: -1 } });
  const set = settingsService.validatePatch({ commission: { defaultPct: 12.5 } }, current);
  assert.deepEqual(set, { 'commission.defaultPct': 12.5 });
});

test('settings: stay GST slabs must rise and end with an open slab', () => {
  invalid({ tax: { stayGstSlabs: [] } });
  invalid({ tax: { stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }] } });                    // no open slab
  invalid({ tax: { stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: 500000, ratePct: 12 }, { uptoNightlyPaise: null, ratePct: 18 }] } });
  const set = settingsService.validatePatch(
    { tax: { stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: null, ratePct: 18 }] } }, current);
  assert.equal(set['tax.stayGstSlabs'].length, 2);
});

test('settings: the host plan cannot be required until the server can encrypt hosts\' details', () => {
  const saved = process.env.FIELD_ENCRYPTION_KEY;
  delete process.env.FIELD_ENCRYPTION_KEY;
  try {
    invalid({ hostPlan: { required: true } });
    assert.deepEqual(settingsService.validatePatch({ hostPlan: { required: false } }, current), { 'hostPlan.required': false });
    process.env.FIELD_ENCRYPTION_KEY = 'a'.repeat(64);
    assert.deepEqual(settingsService.validatePatch({ hostPlan: { required: true } }, current), { 'hostPlan.required': true });
  } finally {
    if (saved === undefined) delete process.env.FIELD_ENCRYPTION_KEY; else process.env.FIELD_ENCRYPTION_KEY = saved;
  }
});

test('settings: unknown fields are ignored', () => {
  assert.deepEqual(settingsService.validatePatch({ hostPlan: { hack: 1 }, nope: true }, current), {});
});
