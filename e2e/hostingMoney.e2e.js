/**
 * End-to-end check of the hosting money flow against a real (throwaway)
 * MongoDB and the real HTTP server. Only Razorpay is replaced by a stand-in.
 *
 * Run:  npm run test:e2e
 * The first run downloads a MongoDB binary (cached afterwards).
 *
 * Safety: this sets its own database URL before the server loads .env
 * (dotenv never overrides a variable that is already set), and stops unless
 * the server is connected to the local test database.
 */
import { test, mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import net from 'net';
import { MongoMemoryServer } from 'mongodb-memory-server';

const url = (rel) => new URL(rel, import.meta.url).href;

/* ------------------------------ environment ------------------------------- */

const mongo = await MongoMemoryServer.create();
const freePort = () => new Promise((resolve) => {
  const srv = net.createServer();
  srv.listen(0, () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const PORT = await freePort();

Object.assign(process.env, {
  MONGO_URI: mongo.getUri('stayfinder_e2e'),
  PORT: String(PORT),
  JWT_SECRET: 'e2e-jwt-secret',
  RAZORPAY_KEY_ID: 'rzp_test_e2e',
  RAZORPAY_KEY_SECRET: 'e2e-key-secret',
  RAZORPAY_WEBHOOK_SECRET: 'e2e-webhook-secret',
  FIELD_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
  EXPIRY_JOB_DISABLED: 'true',
  NODE_ENV: 'test',
});

/* --------------------------- Razorpay stand-in ---------------------------- */

const gateway = {
  orders: new Map(),   // orderId -> amount
  payments: new Map(), // paymentId -> { order_id, amount, status }
  refunds: [],
  seq: 0,
  async createOrder({ amountPaise }) {
    this.seq += 1;
    const id = `order_e2e_${this.seq}`;
    this.orders.set(id, amountPaise);
    return { id, amount: amountPaise };
  },
  async fetchPayment(id) {
    const p = this.payments.get(id);
    if (!p) { const e = new Error('payment not found'); e.statusCode = 404; throw e; }
    return p;
  },
  async refundPayment({ paymentId, amountPaise }) {
    const r = { id: `rfnd_e2e_${this.refunds.length + 1}`, payment_id: paymentId, amount: amountPaise, status: 'processed', created_at: Math.floor(Date.now() / 1000) };
    this.refunds.push(r);
    return r;
  },
  async fetchRefund(paymentId, refundId) {
    const r = this.refunds.find((x) => x.id === refundId && x.payment_id === paymentId);
    if (!r) { const e = new Error('refund not found'); e.statusCode = 404; throw e; }
    return r;
  },
  /** The guest pays in the checkout: returns what the app would send to /verify. */
  pay(orderId) {
    this.seq += 1;
    const paymentId = `pay_e2e_${this.seq}`;
    this.payments.set(paymentId, { id: paymentId, order_id: orderId, amount: this.orders.get(orderId), status: 'captured' });
    const signature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    return { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: signature };
  },
};
mock.module(url('../services/razorpay.service.js'), { exports: { default: gateway } });

// SMS stand-in: OTP tests must never reach the real gateway.
const smsSent = [];
mock.module(url('../utils/sendOtpSms.js'), {
  exports: { sendOtpSms: async (mobile, otp) => { smsSent.push({ mobile, otp }); return { ok: true }; } },
});

/* --------------------------------- server --------------------------------- */

const { default: mongoose } = await import('mongoose');
await import('../index.js');
const { default: User } = await import('../models/user.model.js');
const { default: Admin } = await import('../models/admin.model.js');
const { default: Booking } = await import('../models/booking.model.js');
const { default: HostEarning } = await import('../models/hostEarning.model.js');
const { default: Listing } = await import('../models/listing.model.js');
const { generateToken } = await import('../utils/createToken.js');
const jwt = (await import('jsonwebtoken')).default;

const BASE = `http://127.0.0.1:${PORT}/api/v1`;

const waitForServer = async () => {
  for (let i = 0; i < 100; i += 1) {
    try { await fetch(`${BASE}/subscriptions/plan`); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server did not start');
};

const call = async (method, path, token, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV or empty */ }
  return { status: res.status, body: json, text, headers: res.headers };
};

const DAY = 24 * 60 * 60 * 1000;
let adminRefundedBookingId = null; // set by the payout test: refunded from the payment page
const ymd = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

/** A GSTIN with a correct check character. */
const gstinFor = async (stateCode, pan) => {
  const { default: taxIds } = await import('../utils/taxIds.js');
  const first14 = `${stateCode}${pan}1Z`;
  return first14 + taxIds.gstinCheckChar(first14);
};

let adminToken;
let hostToken;
let guestToken;
let guest2Token;
let host;
let guest;
let listingId;

before(async () => {
  await waitForServer();
  // Never run against anything but the local throwaway database.
  assert.equal(mongoose.connection.host, '127.0.0.1', 'e2e must run against the local test database');
  assert.equal(mongoose.connection.name, 'stayfinder_e2e');

  const admin = await Admin.create({ name: 'Admin', email: 'admin@e2e.test', password: 'x'.repeat(60), role: 'super_admin', status: 'active' });
  adminToken = jwt.sign({ userId: admin._id, userRoles: 'admin', email: admin.email }, process.env.JWT_SECRET, { expiresIn: '1h' });

  host = await User.create({ phone: '9000000001', name: 'Asha Rao', aadhaar: true, face: true, roles: ['guest'], meonKyc: { status: 'verified', pan: { panNumber: 'ABCPE1234F' }, aadhaar: { name: 'Asha Rao', maskedAadhaar: 'XXXX1111' } } });
  guest = await User.create({ phone: '9000000002', name: 'Guest One', roles: ['guest'] });
  const guest2 = await User.create({ phone: '9000000003', name: 'Guest Two', roles: ['guest'] });
  hostToken = generateToken(host._id, host.roles, '');
  guestToken = generateToken(guest._id, guest.roles, '');
  guest2Token = generateToken(guest2._id, guest2.roles, '');
});

after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
  setImmediate(() => process.exit(0)); // the server keeps listening otherwise
});

/* ---------------------------------- flow ---------------------------------- */

test('admin switches on tax and the host plan (GSTIN required first)', async () => {
  let r = await call('PATCH', '/admin/settings', adminToken, { tax: { enabled: true } });
  assert.equal(r.status, 422);

  r = await call('PATCH', '/admin/settings', adminToken, {
    business: { legalName: 'Stay Finder Pvt Ltd', gstin: await gstinFor('29', 'AAACS1234C') },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('GET', '/admin/settings', adminToken);
  assert.equal(r.body.data.settings.commission.defaultPct, 0); // nothing is charged until an admin sets a rate

  r = await call('PATCH', '/admin/settings', adminToken, { tax: { enabled: true }, hostPlan: { required: true }, commission: { defaultPct: 10 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.hostPlanQuote.amountPaise, 11682);

  r = await call('GET', '/subscriptions/plan', hostToken);
  assert.equal(r.body.plan.amountPaise, 11682);
  assert.equal(r.body.required, true);
});

test('host: tax details before paying, then subscribe, become host, list', async () => {
  let r = await call('POST', '/subscriptions/order', hostToken, {});
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'tax_profile_required');

  r = await call('GET', '/users/me/host-tax-profile', hostToken);
  assert.equal(r.body.data.prefillPan, 'ABCPE1234F');
  assert.equal(r.body.data.complete, false);

  r = await call('PUT', '/users/me/host-tax-profile', hostToken, {
    entityType: 'individual', pan: 'ABCPE1234F', nameOnPan: 'Asha Rao', gstStatus: 'unregistered',
    acceptGstDeclaration: true, acceptHostAgreement: true,
    billingAddress: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' },
    payout: { holderName: 'Asha Rao', accountNumber: '123456789012', confirmAccountNumber: '123456789012', ifsc: 'SBIN0001234' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.complete, true);
  assert.equal(r.body.data.panMasked, 'XXXXXX234F');

  // The stored values are encrypted; the app never gets them back.
  const raw = await User.findById(host._id).select('+hostProfile.tax.panEnc +hostProfile.payoutDetails.accountNumberEnc').lean();
  assert.match(raw.hostProfile.tax.panEnc, /^v1:/);
  assert.ok(!JSON.stringify(raw.hostProfile).includes('123456789012'));
  r = await call('GET', '/users/me', hostToken);
  const me = JSON.stringify(r.body);
  assert.ok(!me.includes('ABCPE1234F') && !me.includes('panEnc') && !me.includes('maskedAadhaar'));
  assert.equal(r.body.data.hostProfile.taxProfileComplete, true);

  r = await call('POST', '/users/me/become-host', hostToken);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'subscription_required');

  r = await call('POST', '/subscriptions/order', hostToken, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.amount, 11682);
  const again = await call('POST', '/subscriptions/order', hostToken, {});
  assert.equal(again.body.orderId, r.body.orderId); // tapping Pay twice reuses the open order
  r = await call('POST', '/subscriptions/verify', hostToken, { intentId: r.body.intentId, ...gateway.pay(r.body.orderId) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'active');

  r = await call('GET', '/subscriptions/me', hostToken);
  assert.equal(r.body.status, 'active');
  assert.equal(r.body.canRenew, false);

  r = await call('POST', '/users/me/become-host', hostToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  hostToken = generateToken(host._id, ['guest', 'host'], '');

  r = await call('POST', '/listings/me', hostToken, {
    title: 'Garden room', address: '5 Lake Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560002',
    pricePerNight: 2000, bedrooms: 1, maxGuests: 2, cancellationPolicy: 'strict',
    location: { coordinates: [77.6, 12.97] },
    propertyProofKey: `host-docs/${host._id}/property-proof_1.pdf`,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  listingId = r.body.listing._id;

  // Someone else's document can't be attached.
  r = await call('PATCH', `/listings/me/${listingId}`, hostToken, { propertyProofKey: 'host-docs/someoneelse/property-proof_1.pdf' });
  assert.equal(r.status, 422);

  // Photos: only the host's own uploads (or ones the listing already has).
  const { publicUrlFor } = await import('../config/s3Client.js');
  const own = publicUrlFor(`listings/user/${host._id}/1_0_room.jpg`);
  const theirs = publicUrlFor('listings/user/000000000000000000000001/1_0_room.jpg');
  for (const imageUrls of [[theirs], ['https://evil.example/x.jpg'], [own, 'javascript:alert(1)']]) {
    r = await call('PATCH', `/listings/me/${listingId}`, hostToken, { imageUrls });
    assert.equal(r.status, 422, JSON.stringify(imageUrls));
  }
  r = await call('PATCH', `/listings/me/${listingId}`, hostToken, { imageUrls: [own] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // An admin-added photo already on the listing can be kept by the host.
  const adminPhoto = publicUrlFor('listings/admin/abc/1_0_front.jpg');
  await Listing.updateOne({ _id: listingId }, { $push: { imageUrls: adminPhoto } });
  r = await call('PATCH', `/listings/me/${listingId}`, hostToken, { imageUrls: [adminPhoto, own] });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Upload links: images only, at most 20 at a time.
  r = await call('POST', '/uploads/me/presign', hostToken, { filesMeta: [{ fileName: 'page.html', contentType: 'text/html' }] });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'unsupported_image_type');
  r = await call('POST', '/uploads/me/presign', hostToken, { filesMeta: Array.from({ length: 21 }, (_, i) => ({ fileName: `${i}.jpg`, contentType: 'image/jpeg' })) });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'too_many_files');
});

test('guests see the listing only once approved', async () => {
  let r = await call('GET', `/listings/${listingId}`, guestToken);
  assert.equal(r.status, 404);
  r = await call('GET', '/listings', guestToken);
  assert.equal(r.body.data.listings.length, 0);

  r = await call('POST', `/admin/listings/${listingId}/approve`, adminToken);
  assert.equal(r.status, 200);

  r = await call('GET', '/listings', guestToken);
  assert.equal(r.body.data.listings.length, 1);
  r = await call('GET', '/listings/me', hostToken);
  assert.match(JSON.stringify(r.body), /"effectiveCommissionPct":10/); // hosts see their cut
});

let bookingId;

test('guest books: quote matches order, payment confirms, host earning and invoices recorded', async () => {
  const stay = { listingId, checkInDate: ymd(10), checkOutDate: ymd(12), guests: { adults: 2 } };
  let r = await call('POST', '/bookings/quote', guestToken, stay);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(
    { sub: r.body.breakdown.subtotalPaise, tax: r.body.breakdown.taxPaise, total: r.body.breakdown.amountPaise },
    { sub: 400000, tax: 20000, total: 420000 },
  );
  assert.equal(JSON.stringify(r.body).includes('commission'), false); // guests don't see the host's cut

  const order = await call('POST', '/bookings/order', guestToken, stay);
  assert.equal(order.status, 201, JSON.stringify(order.body));
  assert.equal(order.body.amount, 420000);
  bookingId = order.body.bookingId;

  // A second guest can order the same dates while the first hasn't paid…
  const rival = await call('POST', '/bookings/order', guest2Token, stay);
  assert.equal(rival.status, 201);

  r = await call('POST', '/bookings/verify', guestToken, { bookingId, ...gateway.pay(order.body.orderId) });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // …but when they pay after the first guest, they are refunded in full.
  r = await call('POST', '/bookings/verify', guest2Token, { bookingId: rival.body.bookingId, ...gateway.pay(rival.body.orderId) });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'DATES_UNAVAILABLE_REFUNDED');
  assert.equal(gateway.refunds.at(-1).amount, 420000);

  // New orders for those dates are refused up front.
  r = await call('POST', '/bookings/order', guest2Token, stay);
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'DATES_UNAVAILABLE');

  const b = await Booking.findById(bookingId).lean();
  assert.equal(b.status, 'confirmed');
  assert.equal(b.pricing.hostPayoutPaise, 352400);
  assert.equal(b.taxSnapshot.propertyStateCode, '29');
  assert.match(b.invoices.stay, /^STY\d{4}-\d{6}$/);
  const lines = await HostEarning.find({ bookingId }).lean();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].amountPaise, 352400);

  r = await call('GET', '/hosts/me/bookings', hostToken);
  assert.equal(r.body.data[0].money.youEarnPaise, 352400);
  assert.equal(r.body.data[0].money.commissionPct, 10);
});

test('dates are stored as the calendar days the guest chose, and today is bookable', async () => {
  const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10); // India date
  let r = await call('POST', '/bookings/quote', guest2Token, { listingId, checkInDate: today, checkOutDate: ymd(2), guests: { adults: 1 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  const b = await Booking.findById(bookingId).lean();
  assert.equal(b.checkInDate.toISOString().slice(0, 10), ymd(10));
  assert.equal(b.checkOutDate.toISOString().slice(0, 10), ymd(12));

  r = await call('POST', '/bookings/quote', guest2Token, { listingId, checkInDate: '05/12/2030', checkOutDate: '06/12/2030', guests: { adults: 1 } });
  assert.equal(r.body.code, 'INVALID_DATES');
});

test('past check-in dates are refused', async () => {
  const r = await call('POST', '/bookings/order', guestToken, { listingId, checkInDate: ymd(-3), checkOutDate: ymd(-1), guests: { adults: 1 } });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'INVALID_DATES');
});

test('cancellation under the strict policy refunds half and halves the host\'s share', async () => {
  let r = await call('POST', `/bookings/${bookingId}/cancel`, guestToken, { reason: 'plans changed' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refundAmount, 210000);

  r = await call('POST', `/bookings/${bookingId}/cancel`, guestToken, {});
  assert.equal(r.status, 422); // a second cancel refunds nothing

  const line = await HostEarning.findOne({ bookingId, kind: 'booking' }).lean();
  assert.equal(line.amountPaise, 200000 - 20000 - 3600 - 200);
  const b = await Booking.findById(bookingId).lean();
  // One credit note against the stay invoice, one against the commission invoice.
  assert.deepEqual(b.invoices.creditNotes.map((n) => n.for).sort(), ['commission', 'stay']);

  // The guest who booked can still open the listing page even if it is hidden later.
});

test('a completed stay is paid out once, and a later refund becomes a deduction', async () => {
  const stay = { listingId, checkInDate: ymd(20), checkOutDate: ymd(21), guests: { adults: 1 } };
  const order = await call('POST', '/bookings/order', guestToken, stay);
  await call('POST', '/bookings/verify', guestToken, { bookingId: order.body.bookingId, ...gateway.pay(order.body.orderId) });
  // Pretend both stays' check-in times have passed.
  await HostEarning.updateMany({}, { $set: { payableFrom: new Date(Date.now() - DAY) } });

  let r = await call('GET', '/admin/payouts/due', adminToken);
  assert.equal(r.body.data.length, 1);
  assert.equal(r.body.data[0].canPay, false); // bank account not verified yet

  r = await call('POST', '/admin/payouts', adminToken, { hostId: String(host._id) });
  assert.equal(r.body.code, 'BANK_NOT_VERIFIED');
  r = await call('POST', `/admin/users/${host._id}/payout-account/verify`, adminToken, { verified: true, note: '₹1 test transfer' });
  assert.equal(r.status, 200);

  const [first, second] = await Promise.all([
    call('POST', '/admin/payouts', adminToken, { hostId: String(host._id) }),
    call('POST', '/admin/payouts', adminToken, { hostId: String(host._id) }),
  ]);
  const created = [first, second].filter((x) => x.status === 201);
  assert.equal(created.length, 1, `payout responses: ${first.status} ${second.status}`);
  const payout = created[0].body.data;
  assert.equal(payout.amountPaise, 176200 + 176200); // half of the first stay + the one-night stay

  r = await call('POST', `/admin/payouts/${payout._id}/mark-paid`, adminToken, { reference: 'UTR0001' });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Goodwill refund from the payment page after the payout.
  const payments = await call('GET', `/admin/payments?bookingId=${order.body.bookingId}`, adminToken);
  adminRefundedBookingId = order.body.bookingId;
  r = await call('POST', `/admin/payments/${payments.body.data[0]._id}/refund`, adminToken, { amount: 105000, reason: 'noisy neighbours' });
  assert.equal(r.status, 422); // the admin must say who pays for it
  r = await call('POST', `/admin/payments/${payments.body.data[0]._id}/refund`, adminToken, { amount: 105000, reason: 'noisy neighbours', bearer: 'host' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const adjustment = await HostEarning.findOne({ bookingId: order.body.bookingId, kind: 'adjustment' }).lean();
  assert.ok(adjustment && adjustment.amountPaise < 0, 'refund after payout becomes a deduction');

  r = await call('GET', '/hosts/me/earnings', hostToken);
  assert.equal(r.body.data.summary.paidPaise, 352400);
  assert.ok(r.body.data.summary.duePaise < 0);
});

test('tax reports download as CSV with the month\'s documents', async () => {
  const month = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 7);
  let r = await call('GET', `/admin/reports/gst?month=${month}`, adminToken);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.text, /host_plan_invoice/);
  assert.match(r.text, /stay_invoice/);
  assert.match(r.text, /credit_note_stay/);

  r = await call('GET', `/admin/reports/tds?month=${month}`, adminToken);
  assert.match(r.text, /ABCPE1234F/);
  r = await call('GET', '/admin/reports/gst?month=2026-13', adminToken);
  assert.equal(r.status, 422);
});

test('ending the host plan hides the listing and stops new bookings, but booked guests keep access', async () => {
  let r = await call('POST', `/admin/users/${host._id}/revoke-host-plan`, adminToken, { reason: 'e2e' });
  assert.equal(r.status, 200);

  r = await call('GET', '/listings', guest2Token);
  assert.equal(r.body.data.listings.length, 0);
  r = await call('POST', '/bookings/quote', guest2Token, { listingId, checkInDate: ymd(30), checkOutDate: ymd(31), guests: { adults: 1 } });
  assert.equal(r.body.code, 'LISTING_UNAVAILABLE');
  r = await call('GET', `/listings/${listingId}`, guest2Token);
  assert.equal(r.status, 404);
  r = await call('GET', `/listings/${listingId}`, guestToken); // has bookings there
  assert.equal(r.status, 200);

  r = await call('PATCH', `/listings/me/${listingId}`, hostToken, { title: 'New title' });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'subscription_required');

  const stored = await Listing.findById(listingId).lean();
  assert.equal(stored.hostSubActiveUntil, undefined);
});

test('webhook: a duplicate captured event changes nothing', async () => {
  const stay = { listingId, checkInDate: ymd(40), checkOutDate: ymd(41), guests: { adults: 1 } };
  // Plan back on so the listing is bookable again.
  await call('POST', `/admin/users/${host._id}/grant-premium`, adminToken, { durationDays: 30, reason: 'e2e' });
  const order = await call('POST', '/bookings/order', guestToken, stay);
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const paid = gateway.pay(order.body.orderId);

  const event = JSON.stringify({
    event: 'payment.captured',
    created_at: 1,
    payload: { payment: { entity: { id: paid.razorpayPaymentId, order_id: order.body.orderId, amount: order.body.amount } } },
  });
  const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(event).digest('hex');
  const send = () => fetch(`${BASE}/payments/razorpay/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': 'evt_1' }, body: event,
  });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  await new Promise((r) => setTimeout(r, 300)); // the webhook finishes after responding

  const b = await Booking.findById(order.body.bookingId).lean();
  assert.equal(b.status, 'confirmed');
  assert.equal(await HostEarning.countDocuments({ bookingId: b._id }), 1);

  // The app's own verify afterwards is accepted as already done.
  const r = await call('POST', '/bookings/verify', guestToken, { bookingId: order.body.bookingId, ...paid });
  assert.equal(r.status, 200);
  assert.equal(r.body.idempotent, true);
});

test('invoices: owners get a short-lived link to a printable page; others get nothing', async () => {
  const booking = await Booking.findOne({ 'invoices.stay': { $exists: true } }).lean();
  assert.ok(booking, 'a booking with a stay invoice exists');

  let r = await call('GET', `/invoices/link?kind=stay&id=${booking._id}`, guest2Token);
  assert.equal(r.status, 404); // not their booking

  r = await call('GET', `/invoices/link?kind=stay&id=${booking._id}`, guestToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const page = await fetch(r.body.data.url);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  // The invoice's own policy wins over helmet's, so its Print button
  // (an inline onclick) still works; helmet's other headers still apply.
  assert.equal(page.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:");
  assert.ok(html.includes('onclick="window.print()"'));
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(html.includes(booking.invoices.stay));
  assert.ok(html.includes('Stay Finder Pvt Ltd'));

  r = await call('GET', `/invoices/link?kind=commission&id=${booking._id}`, hostToken);
  assert.equal(r.status, 200);

  const note = booking.invoices.creditNotes?.find((n) => n.for === 'stay');
  if (note) {
    r = await call('GET', `/invoices/link?kind=credit_note&id=${booking._id}&number=${note.number}`, guestToken);
    assert.equal(r.status, 200);
  }

  const forged = await fetch(`${BASE}/invoices/view?t=not-a-token`);
  assert.equal(forged.status, 401);

  r = await call('GET', `/admin/invoices/link?kind=stay&id=${booking._id}`, adminToken);
  assert.equal(r.status, 200);
  assert.match(r.body.data.url, /\/api\/v1\/invoices\/view\?t=/);
});

test('guests never see the host\'s share or tax details on their own bookings', async () => {
  const history = await call('GET', '/bookings/history', guestToken);
  const list = await call('GET', '/bookings', guestToken);
  const one = await call('GET', `/bookings/${list.body.data[0]._id}`, guestToken);
  for (const r of [history, list, one]) {
    const text = JSON.stringify(r.body);
    for (const secret of ['hostPayoutPaise', 'commission', 'tdsPaise', 'taxSnapshot', 'hostPanLast4']) {
      assert.ok(!text.includes(secret), `${secret} leaked`);
    }
  }
  assert.ok(one.body.data.breakdown.amountPaise > 0);

  const me = await call('GET', '/subscriptions/me', hostToken);
  assert.match(me.body.invoices[0].number, /^SUB\d{4}-\d{6}$/);
});

test('completed trips carry the amount paid and invoice numbers, still without host data', async () => {
  // Move a stay into the past so it shows under previous trips.
  const b = await Booking.findOne({ 'invoices.stay': { $exists: true }, guestId: guest._id });
  await Booking.updateOne({ _id: b._id }, { $set: { checkInDate: new Date(Date.now() - 5 * DAY), checkOutDate: new Date(Date.now() - 3 * DAY) } });

  const r = await call('GET', '/bookings/history', guestToken);
  const past = r.body.data.previous.find((x) => String(x._id) === String(b._id));
  assert.ok(past, 'the stay is listed as a previous trip');
  assert.ok(past.breakdown.amountPaise > 0);
  assert.equal(past.invoices.stay, b.invoices.stay);
  const text = JSON.stringify(r.body.data.previous);
  for (const secret of ['hostPayoutPaise', 'commission', 'tdsPaise', 'taxSnapshot']) assert.ok(!text.includes(secret), `${secret} leaked`);
});

test('refunding a host plan payment in full ends that plan and issues a viewable credit note', async () => {
  const before = await call('GET', '/subscriptions/me', hostToken);
  assert.equal(before.body.status, 'active'); // the admin grant from earlier is still running

  const payments = await call('GET', `/admin/payments?userId=${host._id}`, adminToken);
  const planPayment = payments.body.data.find((p) => p.meta?.kind === 'subscription');
  let r = await call('POST', `/admin/payments/${planPayment._id}/refund`, adminToken, { amount: planPayment.amount, reason: 'host asked to leave' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); // no "who pays" needed: not a booking

  const { default: Subscription } = await import('../models/subscription.model.js');
  const sub = await Subscription.findById(planPayment.meta.subscriptionId).lean();
  assert.equal(sub.status, 'cancelled');
  assert.equal(sub.creditNotes.length, 1);

  r = await call('GET', `/invoices/link?kind=credit_note&id=${sub._id}&number=${sub.creditNotes[0].number}`, hostToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const html = await (await fetch(r.body.data.url)).text();
  assert.ok(html.includes('Credit Note') && html.includes(sub.invoiceNumber));

  const month = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 7);
  r = await call('GET', `/admin/reports/gst?month=${month}`, adminToken);
  assert.match(r.text, /credit_note_host_plan/);
});

test('record real response shapes for the app (written only when E2E_SHAPES_FILE is set)', async () => {
  const out = process.env.E2E_SHAPES_FILE;
  if (!out) return;
  const fs = await import('fs');
  const shapes = {};
  const grab = async (name, method, path, token, body) => { shapes[name] = (await call(method, path, token, body)).body; };
  await grab('subscriptions/plan', 'GET', '/subscriptions/plan', hostToken);
  await grab('subscriptions/me', 'GET', '/subscriptions/me', hostToken);
  await grab('users/me/host-tax-profile', 'GET', '/users/me/host-tax-profile', hostToken);
  await grab('bookings/quote', 'POST', '/bookings/quote', guest2Token, { listingId, checkInDate: ymd(50), checkOutDate: ymd(52), guests: { adults: 1 } });
  await grab('bookings/history', 'GET', '/bookings/history', guestToken);
  await grab('listings/me', 'GET', '/listings/me', hostToken);
  await grab('listings/me/earnings-preview', 'GET', `/listings/me/earnings-preview?pricePerNight=2000&listingId=${listingId}`, hostToken);
  await grab('hosts/me/bookings', 'GET', '/hosts/me/bookings?scope=upcoming', hostToken);
  await grab('hosts/me/bookings?past', 'GET', '/hosts/me/bookings?scope=past', hostToken);
  await grab('hosts/me/earnings', 'GET', '/hosts/me/earnings', hostToken);
  await grab('users/me', 'GET', '/users/me', hostToken);
  fs.writeFileSync(out, JSON.stringify(shapes, null, 2));
});

test('KYC review: checks are computed, and an override changes what hosting actually checks', async () => {
  const person = await User.create({
    phone: '9000000077', name: 'Kiran', aadhaar: false, face: false, roles: ['guest'],
    meonKyc: { status: 'link_generated', aadhaar: { name: 'Kiran Rao', dob: '01-01-1995', maskedAadhaar: 'xxxxxxxx1234' } },
  });
  const personToken = generateToken(person._id, ['guest'], '');

  let r = await call('GET', `/admin/kyc/${person._id}`, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.aadhaar.name, 'Kiran Rao');
  assert.ok(r.body.data.checks.some((c) => c.key === 'name_profile' && c.result === 'warn'));

  // Face can't be approved before Aadhaar.
  r = await call('POST', `/admin/kyc/${person._id}/override`, adminToken, { step: 'face', status: 'verified', reason: 'video call' });
  assert.equal(r.status, 422);

  r = await call('POST', `/admin/kyc/${person._id}/override`, adminToken, { step: 'aadhaar', status: 'verified', reason: 'checked original Aadhaar' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('POST', `/admin/kyc/${person._id}/override`, adminToken, { step: 'face', status: 'verified', reason: 'video call' });
  assert.equal(r.status, 200);

  const after = await User.findById(person._id).lean();
  assert.equal(after.aadhaar, true);
  assert.equal(after.face, true);

  // The overrides now count: KYC no longer blocks this person from subscribing.
  r = await call('POST', '/subscriptions/order', personToken, {});
  assert.notEqual(r.body?.code, 'kyc_required');

  r = await call('GET', `/admin/kyc/${person._id}`, adminToken);
  assert.equal(r.body.data.history.filter((h) => h.type === 'admin').length, 2);
  assert.equal(r.body.data.steps.face.verified, true);

  // Failing Aadhaar withdraws face verification too.
  await call('POST', `/admin/kyc/${person._id}/override`, adminToken, { step: 'aadhaar', status: 'failed', reason: 'document mismatch' });
  const failed = await User.findById(person._id).lean();
  assert.deepEqual([failed.aadhaar, failed.face], [false, false]);

  r = await call('POST', `/admin/kyc/${person._id}/documents`, adminToken, {});
  assert.equal(r.status, 422); // a reason is required
});

test('reviews: each is checked against stays and the listing owner; filters and summary agree', async () => {
  const { default: Feedback } = await import('../models/feedback.model.js');
  await Feedback.deleteMany({});
  const ghost = await User.create({ phone: '9000000099', name: 'Gone', roles: ['guest'], status: 'deleted' });
  const guest2 = await User.findOne({ phone: '9000000003' }).lean();
  // guest's stay at the listing is over; guest2 never stayed; host reviews own listing
  await Booking.updateMany({ guestId: guest._id, listingId, status: { $in: ['confirmed', 'completed'] } }, { $set: { checkOutDate: new Date(Date.now() - DAY) } });
  await Feedback.create([
    { listing: listingId, user: guest._id, rating: 5, reviewText: 'Lovely garden room' },
    { listing: listingId, user: guest2._id, rating: 1, reviewText: 'Terrible place' },
    { listing: listingId, user: host._id, rating: 5, reviewText: 'Best stay ever' },
    { listing: listingId, user: ghost._id, rating: 3, reviewText: ' ' },
  ]);

  let r = await call('GET', '/admin/feedbacks?sort=highest', adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.length, 4);
  const list = r.body.data;
  const by = (text) => list.find((x) => x.reviewText.trim() === text);
  assert.equal(by('Lovely garden room').flags.verifiedStay, true);
  assert.equal(by('Terrible place').flags.verifiedStay, false);
  assert.equal(by('Best stay ever').flags.ownListing, true);
  assert.equal(by('').flags.reviewerGone, true);
  assert.equal(by('').reviewer, null);
  assert.equal(by('Lovely garden room').listing.title, 'Garden room');

  r = await call('GET', '/admin/feedbacks?flag=attention', adminToken);
  assert.deepEqual(r.body.data.map((x) => x.reviewText.trim()).sort(), ['', 'Best stay ever', 'Terrible place']);
  r = await call('GET', '/admin/feedbacks?flag=own_listing', adminToken);
  assert.equal(r.body.data.length, 1);
  r = await call('GET', '/admin/feedbacks?q=garden', adminToken);
  assert.equal(r.body.data.length, 1);
  r = await call('GET', '/admin/feedbacks?listing=garden&reviewer=Guest', adminToken);
  assert.equal(r.body.data.length, 2);
  r = await call('GET', '/admin/feedbacks?ratings=1,3', adminToken);
  assert.equal(r.body.pagination.total ?? r.body.data.length, 2);

  r = await call('GET', '/admin/feedbacks/summary', adminToken);
  assert.equal(r.body.data.total, 4);
  assert.equal(r.body.data.averageRating, 3.5);
  assert.deepEqual(r.body.data.distribution.map((d) => d.count), [2, 0, 1, 0, 1]);
  assert.equal(r.body.data.flags.attention, 3);

  const target = by('Terrible place');
  r = await call('DELETE', `/admin/feedbacks/${target._id}`, adminToken, {});
  assert.equal(r.status, 422); // reason required
  r = await call('DELETE', `/admin/feedbacks/${target._id}`, adminToken, { reason: 'No stay on record' });
  assert.equal(r.status, 200);
  const { default: AuditLog } = await import('../models/auditLog.model.js');
  const log = await AuditLog.findOne({ action: 'feedback.delete' }).lean();
  assert.equal(log.payload.reviewText, 'Terrible place');
});

test('posting a review: only after a stay, never on your own listing, 1–5 stars, text optional', async () => {
  const { default: Feedback } = await import('../models/feedback.model.js');
  await Feedback.deleteMany({});
  const guest2 = await User.findOne({ phone: '9000000003' }).lean();
  const guest2Fresh = generateToken(guest2._id, ['guest'], '');

  // guest has a stay at this listing; make its check-out day already past.
  await Booking.updateMany({ guestId: guest._id, listingId, status: { $in: ['confirmed', 'completed'] } },
    { $set: { checkOutDate: new Date(Date.now() - DAY) } });

  let r = await call('POST', `/feedbacks/${listingId}`, guest2Fresh, { rating: 5, reviewText: 'Great!' });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'review_requires_stay');

  r = await call('POST', `/feedbacks/${listingId}`, hostToken, { rating: 5, reviewText: 'Best place' });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'own_listing');

  for (const bad of [0, 6, 3.5, 'five', null]) {
    r = await call('POST', `/feedbacks/${listingId}`, guestToken, { rating: bad });
    assert.equal(r.body.code, 'invalid_rating', `rating ${bad}`);
  }
  r = await call('POST', `/feedbacks/${listingId}`, guestToken, { rating: 4, reviewText: 'x'.repeat(1001) });
  assert.equal(r.body.code, 'review_too_long');

  r = await call('POST', `/feedbacks/${listingId}`, guestToken, { rating: 4 }); // rating only
  assert.equal(r.status, 201, JSON.stringify(r.body));
  r = await call('PUT', `/feedbacks/${listingId}`, guestToken, { reviewText: 'Quiet and clean' });
  assert.equal(r.status, 200);
  const saved = await Feedback.find({ user: guest._id, listing: listingId }).lean();
  assert.equal(saved.length, 1); // one review per guest per listing
  assert.deepEqual([saved[0].rating, saved[0].reviewText], [4, 'Quiet and clean']);

  r = await call('POST', '/feedbacks/not-an-id', guestToken, { rating: 4 });
  assert.equal(r.status, 400);

  // Trips say which past stays can be reviewed (cancelled ones can't).
  r = await call('GET', '/bookings/history', guestToken);
  for (const p of r.body.data.previous) {
    assert.equal(p.canReview, ['confirmed', 'accepted', 'completed'].includes(p.status));
  }
});

test('several host plans: admin defines them, hosts see only those on sale and buy the one they pick', async () => {
  // Before any list is saved, the single plan from the old settings shows as one plan.
  let r = await call('GET', '/admin/settings', adminToken);
  assert.deepEqual(r.body.data.settings.hostPlan.plans.map((p) => p.id), ['standard']);
  assert.equal(r.body.data.hostPlanQuotes.length, 1);

  // Same price, different lengths: the two must never share an order.
  r = await call('PATCH', '/admin/settings', adminToken, { hostPlan: { plans: [
    { id: 'standard', name: 'Yearly', pricePaise: 9900, durationCount: 1, durationUnit: 'year' },
    { name: 'Half-yearly', description: 'Try hosting for six months', pricePaise: 9900, durationCount: 6, durationUnit: 'month', recommended: true },
    { name: 'Monthly', pricePaise: 1500, durationCount: 1, durationUnit: 'month', onSale: false },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const quotes = r.body.data.hostPlanQuotes;
  assert.deepEqual(quotes.map((q) => q.name), ['Yearly', 'Half-yearly', 'Monthly']);
  const [yearly, halfYear, monthly] = quotes;
  assert.equal(yearly.planId, 'standard');
  assert.equal(yearly.activeHosts, 0); // the earlier host's plan was refunded; their grant names no plan

  // Every plan on sale off while the plan is required: refused.
  r = await call('PATCH', '/admin/settings', adminToken, { hostPlan: { plans: quotes.map((q) => ({
    id: q.planId, name: q.name, pricePaise: q.basePaise, durationCount: q.durationCount, durationUnit: q.durationUnit, onSale: false,
  })) } });
  assert.equal(r.status, 422);

  r = await call('GET', '/subscriptions/plan', guestToken);
  assert.deepEqual(r.body.plans.map((p) => p.name), ['Yearly', 'Half-yearly']);
  assert.equal(r.body.plan.planId, halfYear.planId); // the default is the recommended plan
  assert.equal(r.body.plans[1].description, 'Try hosting for six months');

  // A new host, ready to pay.
  const person = await User.create({ phone: '9000000091', name: 'Ravi Kumar', aadhaar: true, face: true, roles: ['guest'] });
  const token = generateToken(person._id, person.roles, '');
  r = await call('PUT', '/users/me/host-tax-profile', token, {
    entityType: 'individual', pan: 'BCDPK5678L', nameOnPan: 'Ravi Kumar', gstStatus: 'unregistered',
    acceptGstDeclaration: true, acceptHostAgreement: true,
    billingAddress: { line1: '1 Hill Road', city: 'Mysuru', state: 'Karnataka', pincode: '570001' },
    payout: { holderName: 'Ravi Kumar', accountNumber: '998877665544', confirmAccountNumber: '998877665544', ifsc: 'SBIN0001234' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  r = await call('POST', '/subscriptions/order', token, { planId: monthly.planId });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'UNKNOWN_PLAN');
  r = await call('POST', '/subscriptions/order', token, { planId: 'nope' });
  assert.equal(r.body.code, 'UNKNOWN_PLAN');

  const yearOrder = await call('POST', '/subscriptions/order', token, { planId: yearly.planId });
  const halfOrder = await call('POST', '/subscriptions/order', token, { planId: halfYear.planId });
  assert.equal(yearOrder.status, 201, JSON.stringify(yearOrder.body));
  assert.equal(halfOrder.status, 201, JSON.stringify(halfOrder.body));
  assert.equal(yearOrder.body.amount, halfOrder.body.amount);
  assert.notEqual(yearOrder.body.orderId, halfOrder.body.orderId);
  assert.equal(halfOrder.body.planName, 'Half-yearly');
  const halfAgain = await call('POST', '/subscriptions/order', token, { planId: halfYear.planId });
  assert.equal(halfAgain.body.orderId, halfOrder.body.orderId);

  r = await call('POST', '/subscriptions/verify', token, { intentId: halfOrder.body.intentId, ...gateway.pay(halfOrder.body.orderId) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.planName, 'Half-yearly');

  r = await call('GET', '/subscriptions/me', token);
  assert.equal(r.body.status, 'active');
  assert.equal(r.body.planName, 'Half-yearly');
  assert.equal(r.body.planId, halfYear.planId);
  const months = (new Date(r.body.activeUntil) - Date.now()) / DAY / 30.4;
  assert.ok(months > 5.8 && months < 6.2, `about six months, got ${months}`);

  r = await call('GET', '/admin/settings', adminToken);
  assert.equal(r.body.data.hostPlanQuotes.find((q) => q.planId === halfYear.planId).activeHosts, 1);

  // Renaming a plan later never changes what was bought.
  r = await call('PATCH', '/admin/settings', adminToken, { hostPlan: { plans: [
    { id: yearly.planId, name: 'Yearly', pricePaise: 9900, durationCount: 1, durationUnit: 'year', recommended: true },
    { id: halfYear.planId, name: 'Six months', pricePaise: 12900, durationCount: 6, durationUnit: 'month' },
  ] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('GET', '/subscriptions/me', token);
  assert.equal(r.body.planName, 'Half-yearly');
});

test('admin users list: tabs agree with their counts, KYC follows the hosting checks, no identity data is sent', async () => {
  await User.create([
    { phone: '9000000201', name: 'Meon Only', roles: ['guest'], aadhaar: false, face: false, meonKyc: { status: 'verified', aadhaar: { name: 'Meon Only', maskedAadhaar: 'XXXX2222' }, pan: { panNumber: 'ZZZPZ9999Z' } } },
    { phone: '9000000202', name: 'Kyc Failed', roles: ['guest'], meonKyc: { status: 'failed' } },
    { phone: '9000000203', name: 'Paused Person', roles: ['guest'], status: 'suspended', suspensionReason: 'spam' },
    { phone: 'deleted_9000000204', deletedPhone: '9000000204', name: 'Gone Person', roles: ['guest'], status: 'deleted' },
    { phone: '9000000205', roles: ['guest'] },
    { phone: '9000000206', name: 'Face Mismatch', roles: ['guest'], status: 'suspended', aadhaar: true, face: false, faceMatchPercent: 6.9, faceUrl: 'https://example.invalid/selfie.jpg', meonKyc: { status: 'verified' } },
  ]);

  const summary = (await call('GET', '/admin/users/summary', adminToken)).body.data;
  for (const [view, n] of Object.entries(summary.views)) {
    const r = await call('GET', `/admin/users?view=${view}&limit=100`, adminToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.pagination.total, n, `${view} count`);
  }
  const totalKyc = Object.values(summary.kyc).reduce((a, b) => a + b, 0);
  assert.equal(totalKyc, summary.views.all); // every live account has exactly one KYC state

  let r = await call('GET', '/admin/users?limit=100', adminToken);
  const text = JSON.stringify(r.body);
  for (const secret of ['XXXX2222', 'ZZZPZ9999Z', 'maskedAadhaar', 'panNumber', 'panEnc', 'faceUrl']) assert.ok(!text.includes(secret), `${secret} leaked`);
  const meonOnly = r.body.data.find((u) => u.phone === '9000000201');
  assert.equal(meonOnly.kyc.state, 'in_progress'); // the provider said verified, but face isn't done
  assert.equal(r.body.data.find((u) => u.phone === '9000000202').kyc.state, 'failed');
  r = await call('GET', '/admin/users?view=suspended', adminToken);
  const mismatch = r.body.data.find((u) => u.phone === '9000000206');
  assert.deepEqual(mismatch.kyc, { state: 'failed', aadhaar: true, face: false, faceFailed: true }); // as the KYC review screen says
  assert.ok(!JSON.stringify(r.body).includes('selfie.jpg'));
  // Suspended with failed KYC counts once.
  const both = (await call('GET', '/admin/users?view=kyc_failed&limit=100', adminToken)).body.data.filter((u) => u.status === 'suspended').length;
  assert.equal(summary.attention, summary.views.kyc_failed + summary.views.suspended - both);
  r = await call('GET', '/admin/users?status=deleted', adminToken); // older link
  assert.ok(r.body.data.length >= 1 && r.body.data.every((u) => u.status === 'deleted'));
  r = await call('GET', '/admin/users?limit=100', adminToken);
  assert.ok(!r.body.data.some((u) => u.status === 'deleted'));
  const hostRow = r.body.data.find((u) => String(u._id) === String(host._id));
  assert.equal(hostRow.activity.listings >= 1, true);

  const listed = (await call('GET', `/admin/users?q=${meonOnly.phone}`, adminToken)).body.data.find((u) => String(u._id) === String(meonOnly._id));
  r = await call('GET', `/admin/users/${meonOnly._id}`, adminToken);
  assert.ok(!JSON.stringify(r.body).includes('XXXX2222'));
  assert.equal(r.body.data.user.meonKyc.status, 'verified');
  // The detail page's KYC state is the list's, not the provider's word.
  assert.deepEqual(r.body.data.kyc, listed.kyc);
  assert.equal(typeof r.body.data.stats.paidBookings, 'number');

  r = await call('GET', '/admin/users?q=(', adminToken);
  assert.equal(r.status, 200);
  r = await call('GET', '/admin/users?q=9000000204', adminToken);   // a deleted account, by its old phone
  assert.deepEqual(r.body.data.map((u) => u.name), ['Gone Person']);
  r = await call('GET', '/admin/users?view=guests&limit=100', adminToken);
  assert.ok(!r.body.data.some((u) => u.roles.includes('host')));
  r = await call('GET', '/admin/users?role=host&limit=100', adminToken); // older filter still works
  assert.ok(r.body.data.length >= 1 && r.body.data.every((u) => u.roles.includes('host')));
  r = await call('GET', '/listings?q=(', guestToken);
  assert.equal(r.status, 200);
});

test('admin bookings list: tabs split paid bookings exactly, unpaid attempts kept apart, search across people and places', async () => {
  const s = (await call('GET', '/admin/bookings/summary', adminToken)).body.data;
  const v = s.views;
  assert.equal(v.all, v.upcoming + v.staying + v.completed + v.cancelled);
  const unpaid = await call('GET', '/admin/bookings?view=unpaid&limit=100', adminToken);
  assert.ok(unpaid.body.data.every((b) => ['pending_payment', 'expired', 'failed', 'pending', 'rejected'].includes(b.status)));
  for (const [view, n] of Object.entries(v)) {
    const r = await call('GET', `/admin/bookings?view=${view}&limit=100`, adminToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.pagination.total, n, `${view} count`);
    if (view !== 'all') for (const b of r.body.data) assert.equal(b.stage, view, `${view} row stage`);
  }

  let r = await call('GET', '/admin/bookings?limit=100', adminToken);
  assert.ok(!r.body.data.some((b) => b.stage === 'unpaid'));
  const text = JSON.stringify(r.body);
  assert.ok(!text.includes('razorpaySignature') && !text.includes('hostGstin'));
  const row = r.body.data[0];
  assert.ok(row.listing?.title && row.guest && typeof row.money.paidPaise === 'number' && row.nights >= 1);

  r = await call('GET', '/admin/bookings?q=Garden&limit=100', adminToken);           // listing title
  assert.ok(r.body.data.length >= 1 && r.body.data.every((b) => b.listing.title === 'Garden room'));
  r = await call('GET', '/admin/bookings?q=Asha&limit=100', adminToken);             // the host's name
  assert.ok(r.body.data.length >= 1);
  r = await call('GET', '/admin/bookings?q=(', adminToken);
  assert.equal(r.status, 200);
  r = await call('GET', '/admin/bookings?status=expired&limit=100', adminToken);    // older link
  assert.ok(r.body.data.every((b) => b.status === 'expired'));
  r = await call('GET', `/admin/bookings?dates=stay&from=${ymd(50)}&to=${ymd(51)}`, adminToken);
  for (const b of r.body.data) assert.ok(b.checkOutDate.slice(0, 10) > ymd(50) && b.checkInDate.slice(0, 10) <= ymd(51));
});

test('admin listings list: tabs split all listings exactly, the review queue says what is missing, hidden-by-plan is its own tab', async () => {
  const { default: Listing } = await import('../models/listing.model.js');
  const base = { hostId: host._id, address: '1 Road', city: 'Hubballi', state: 'Karnataka', pincode: '580020', pricePerNight: 1500, bedrooms: 1, maxGuests: 2, location: { type: 'Point', coordinates: [75.1, 15.3] } };
  await Listing.create([
    { ...base, title: 'Waiting room A', status: 'pending_review', imageUrls: ['a.jpg'] },
    { ...base, title: 'Paused room', status: 'paused' },
    { ...base, title: 'Draft room', status: 'draft' },
  ]);

  const s = (await call('GET', '/admin/listings/summary', adminToken)).body.data;
  const v = s.views;
  assert.equal(v.all, v.review + v.live + v.hidden_host + v.hidden_no_plan + v.paused + v.rejected + v.draft);
  for (const [view, n] of Object.entries(v)) {
    const r = await call('GET', `/admin/listings?view=${view}&limit=100`, adminToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.pagination.total, n, `${view} count`);
  }
  assert.ok(s.review.waiting >= 1 && s.review.oldestWaitingSince);

  let r = await call('GET', '/admin/listings?view=review&limit=100', adminToken);
  const waiting = r.body.data.find((l) => l.title === 'Waiting room A');
  assert.ok(waiting.missing.includes('property_proof') && waiting.missing.includes('photos') && waiting.missing.includes('description'));
  assert.ok(!waiting.missing.includes('location'));
  assert.equal(waiting.visibleToGuests, false);
  assert.ok(!('propertyProofKey' in waiting) && !('location' in waiting));

  r = await call('GET', '/admin/listings?view=live&limit=100', adminToken);
  assert.ok(r.body.data.every((l) => l.visibleToGuests));
  r = await call('GET', '/admin/listings?view=hidden_no_plan&limit=100', adminToken);
  assert.ok(r.body.data.every((l) => !l.visibleToGuests && l.hiddenByPlan));

  r = await call('GET', '/admin/listings?q=Asha&limit=100', adminToken);   // host name
  assert.ok(r.body.data.length >= 1 && r.body.data.every((l) => String(l.hostId._id) === String(host._id)));
  r = await call('GET', '/admin/listings?city=hubballi&limit=100', adminToken);
  assert.equal(r.body.data.length, 3);
  r = await call('GET', '/admin/listings?status=draft', adminToken);       // older link
  assert.ok(r.body.data.every((l) => l.status === 'draft'));
  r = await call('GET', '/admin/listings?q=(', adminToken);
  assert.equal(r.status, 200);
});

test('review waiting time survives a host plan change; bookings search reaches unpaid attempts', async () => {
  const { default: Listing } = await import('../models/listing.model.js');
  const waiting = await Listing.findOne({ title: 'Waiting room A' }).lean();
  const r0 = await call('POST', `/admin/users/${host._id}/grant-premium`, adminToken, { durationDays: 10, reason: 'e2e' });
  assert.ok([200, 201].includes(r0.status), JSON.stringify(r0.body));
  const after = await Listing.findById(waiting._id).lean();
  assert.equal(after.updatedAt.getTime(), waiting.updatedAt.getTime());

  const { default: Booking } = await import('../models/booking.model.js');
  const attempt = await Booking.findOne({ status: { $in: ['expired', 'pending_payment', 'failed'] } }).lean()
    || await Booking.create({ listingId, guestId: guest._id, hostId: host._id, checkInDate: new Date(ymd(70)), checkOutDate: new Date(ymd(71)), amountPaise: 1000, status: 'expired', razorpayOrderId: 'order_e2e_unpaid' });
  const r = await call('GET', `/admin/bookings?q=${attempt._id}`, adminToken);
  assert.deepEqual(r.body.data.map((b) => String(b._id)), [String(attempt._id)]);
  assert.equal(r.body.data[0].stage, 'unpaid');
});

test('city suggestions: grouped ignoring case, best match first, narrowed by state', async () => {
  const { default: Listing } = await import('../models/listing.model.js');
  const base = { hostId: host._id, address: '1 Road', state: 'Karnataka', pincode: '570001', pricePerNight: 1500, bedrooms: 1, maxGuests: 2, status: 'draft', location: { type: 'Point', coordinates: [76.6, 12.3] } };
  await Listing.create([{ ...base, title: 'm1', city: 'Mysuru' }, { ...base, title: 'm2', city: 'mysuru ' }, { ...base, title: 'k1', city: 'Kumysa' }, { ...base, title: 'g1', city: 'Panaji', state: 'Goa' }]);

  let r = await call('GET', '/admin/listings/cities?q=mys', adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.data[0].city, 'Mysuru');                       // starts with the text, so first
  assert.ok(r.body.data[0].count >= 2);                              // "Mysuru" and "mysuru " are one city
  assert.ok(r.body.data.some((c) => c.city === 'Kumysa'));           // contains the text, later
  assert.ok(r.body.data.findIndex((c) => c.city === 'Kumysa') > 0);
  r = await call('GET', '/admin/listings/cities?q=pan&state=Karnataka', adminToken);
  assert.ok(!r.body.data.some((c) => c.city === 'Panaji'));
  r = await call('GET', '/admin/listings/cities?q=pan', adminToken);
  assert.deepEqual(r.body.data.find((c) => c.city === 'Panaji').states, ['Goa']);
  r = await call('GET', '/admin/listings/cities?q=(', adminToken);
  assert.equal(r.status, 200);
});

test('listing detail: paid bookings only, review checks, host details and the admin history', async () => {
  const { default: Booking } = await import('../models/booking.model.js');
  const paid = await Booking.countDocuments({ listingId, status: { $nin: ['pending_payment', 'expired', 'failed', 'pending', 'rejected'] } });
  const all = await Booking.countDocuments({ listingId });

  const r = await call('GET', `/admin/listings/${listingId}`, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.equal(d.stats.bookings, paid);
  assert.ok(all >= paid);
  assert.equal(d.listing._id, String(listingId));                   // the edit form's shape is unchanged
  assert.ok(d.stats.ratingCounts.length === 5);
  assert.deepEqual(d.review.checks.map((c) => c.key).slice(0, 6), ['property_proof', 'photos', 'description', 'location', 'host_account', 'host_kyc']);
  assert.equal(d.review.checks.find((c) => c.key === 'host_kyc').ok, true);
  assert.equal(d.host.phone, '9000000001');
  assert.ok(d.history.some((h) => h.action === 'listing.approve' && h.label === 'Approved' && h.by));
  assert.ok(d.recentBookings.every((b) => !['expired', 'pending_payment', 'failed'].includes(b.status)));

  // A deleted host shows the phone they had, not the placeholder.
  const { default: Listing } = await import('../models/listing.model.js');
  const gone = await User.create({ phone: 'deleted_x_9000000501', deletedPhone: '9000000501', deletedEmail: 'gone@example.com', email: 'deleted_x_gone@example.com', name: 'Gone Host', roles: ['guest', 'host'], status: 'deleted' });
  const orphan = await Listing.create({ hostId: gone._id, title: 'Orphan', address: 'x', city: 'Mysuru', state: 'Karnataka', pincode: '570001', pricePerNight: 900, bedrooms: 1, maxGuests: 1, status: 'pending_review', location: { type: 'Point', coordinates: [0, 0] } });
  const o = (await call('GET', `/admin/listings/${orphan._id}`, adminToken)).body.data;
  assert.deepEqual([o.host.phone, o.host.email, o.host.deleted], ['9000000501', 'gone@example.com', true]);
  assert.equal(o.review.checks.find((c) => c.key === 'location').ok, false);
  assert.deepEqual(o.review.checks.find((c) => c.key === 'host_account'), { key: 'host_account', ok: false, detail: 'deleted' });
  assert.equal(o.review.hostAccount, 'deleted');
  assert.equal(d.review.checks.find((c) => c.key === 'host_account').ok, true);
  assert.ok(Array.isArray(d.history));
});

test('booking detail: no signature or listing internals, the cancel preview matches the real cancel, history by role', async () => {
  const { default: Payment } = await import('../models/payment.model.js');
  const base = await Booking.findById(bookingId).lean(); // has a full pricing breakdown
  const { settlement, ...pricing } = base.pricing;
  const checkIn = new Date(`${ymd(3)}T00:00:00Z`);
  const b = await Booking.create({
    listingId, hostId: host._id, guestId: guest._id,
    checkInDate: checkIn, checkOutDate: new Date(checkIn.getTime() + 2 * DAY),
    guests: { adults: 2 }, status: 'confirmed', cancellationPolicy: 'moderate',
    amountPaise: pricing.guestTotalPaise, subtotalPaise: pricing.subtotalPaise, taxPaise: pricing.stayGstPaise,
    pricing, razorpayOrderId: 'order_detail_1', razorpayPaymentId: 'pay_detail_1', razorpaySignature: 'secret-signature',
    confirmedAt: new Date(),
  });
  await Payment.create({ userId: guest._id, bookingId: b._id, amount: pricing.guestTotalPaise, status: 'captured', razorpayOrderId: 'order_detail_1', razorpayPaymentId: 'pay_detail_1', capturedAt: new Date() });
  await HostEarning.create({ hostId: host._id, bookingId: b._id, listingId, kind: 'booking', amountPaise: pricing.hostPayoutPaise, payableFrom: new Date(checkIn.getTime() + DAY) });

  let r = await call('GET', `/admin/bookings/${b._id}`, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  const raw = JSON.stringify(d);
  assert.equal(raw.includes('secret-signature'), false);
  assert.equal(raw.includes('propertyProof'), false);
  assert.equal(raw.includes('"address"'), false);
  assert.equal(d.booking._id, String(b._id));
  assert.equal(d.stage, 'upcoming');
  assert.equal(d.nights, 2);
  assert.equal(d.listing._id, String(listingId));
  assert.equal(d.guest.phone, '9000000002');
  assert.equal(d.host.kycVerified, true);
  assert.equal(d.payment.razorpayPaymentId, 'pay_detail_1');
  assert.deepEqual(d.earnings.map((e) => [e.kind, e.status, e.amountPaise]), [['booking', 'open', pricing.hostPayoutPaise]]);
  assert.equal(d.cancel.allowed, true);
  assert.equal(d.cancel.paid, true);
  assert.equal(d.cancel.stayStarted, false);
  assert.equal(d.cancel.options.full.refundPaise, pricing.guestTotalPaise);
  assert.equal(d.cancel.options.full.hostPayoutPaise, 0);
  assert.equal(d.cancel.options.none.refundPaise, 0);
  assert.equal(d.cancel.options.none.hostPayoutPaise, pricing.hostPayoutPaise);
  assert.equal(d.cancel.options.policy.refundFraction, 0.5); // moderate, 1–5 days before check-in
  assert.ok(d.cancel.options.policy.refundPaise > 0 && d.cancel.options.policy.refundPaise < pricing.guestTotalPaise);
  assert.deepEqual(d.history, []);

  // The real cancel refunds and settles exactly what the preview said.
  const preview = d.cancel.options.policy;
  r = await call('POST', `/admin/bookings/${b._id}/cancel`, adminToken, { reason: 'host emergency', refundMode: 'policy' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.refundAmount, preview.refundPaise);
  const after = await Booking.findById(b._id).lean();
  assert.equal(after.pricing.settlement.hostPayoutPaise, preview.hostPayoutPaise);
  assert.equal((await HostEarning.findOne({ bookingId: b._id, kind: 'booking' }).lean()).amountPaise, preview.hostPayoutPaise);

  const c = (await call('GET', `/admin/bookings/${b._id}`, adminToken)).body.data;
  assert.equal(c.stage, 'cancelled');
  assert.equal(c.cancel.allowed, false);
  assert.equal(c.cancel.options, null);
  assert.deepEqual(c.cancelledBy, { kind: 'admin', email: 'admin@e2e.test' });
  assert.equal(c.payment.refundedPaise, preview.refundPaise);
  assert.equal(c.payment.refunds.length, 1);
  const h = c.history.find((x) => x.action === 'booking.cancel');
  assert.ok(h && h.label === 'Cancelled the booking' && h.reason === 'host emergency' && h.by === 'admin@e2e.test');

  // Other admin roles don't get the history; a rejected request can't be cancelled.
  const support = await Admin.create({ name: 'Support', email: 'support@e2e.test', password: 'x'.repeat(60), role: 'support', status: 'active' });
  const supportToken = jwt.sign({ userId: support._id, userRoles: 'admin', email: support.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const s = (await call('GET', `/admin/bookings/${b._id}`, supportToken)).body.data;
  assert.equal(s.history, null);
  const rejected = await Booking.create({ listingId, hostId: host._id, guestId: guest._id, checkInDate: checkIn, checkOutDate: new Date(checkIn.getTime() + DAY), status: 'rejected', amountPaise: 1000 });
  const rj = (await call('GET', `/admin/bookings/${rejected._id}`, adminToken)).body.data;
  assert.equal(rj.cancel.allowed, false);
  assert.equal(rj.stage, 'unpaid');

  // A guest who paid for dates someone else had just taken was refunded automatically: not their cancellation.
  const auto = await Booking.findOne({ cancellationReason: 'dates_unavailable' }).lean();
  const ad = (await call('GET', `/admin/bookings/${auto._id}`, adminToken)).body.data;
  assert.deepEqual(ad.cancelledBy, { kind: 'system', email: null });
  assert.equal(ad.guest.history.cancelledByGuest, 0);
  assert.equal(ad.refundNeedsAttention, false);
  assert.equal(d.hostSource, 'booking');

  // Older bookings don't record the host: the listing's owner is shown, or that the owner is gone.
  const old = await Booking.create({ listingId, guestId: guest._id, checkInDate: checkIn, checkOutDate: new Date(checkIn.getTime() + DAY), status: 'completed', amountPaise: 100 });
  const od = (await call('GET', `/admin/bookings/${old._id}`, adminToken)).body.data;
  assert.equal(od.hostSource, 'listing');
  assert.equal(od.host.phone, '9000000001');
  const ownerless = await Listing.create({ hostId: new mongoose.Types.ObjectId(), title: 'Ownerless', address: 'x', city: 'Mysuru', state: 'Karnataka', pincode: '570001', pricePerNight: 900, bedrooms: 1, maxGuests: 1, status: 'active', location: { type: 'Point', coordinates: [0, 0] } });
  const old2 = await Booking.create({ listingId: ownerless._id, guestId: guest._id, checkInDate: checkIn, checkOutDate: new Date(checkIn.getTime() + DAY), status: 'completed', amountPaise: 100 });
  const od2 = (await call('GET', `/admin/bookings/${old2._id}`, adminToken)).body.data;
  assert.equal(od2.hostSource, 'listing_owner_missing');
  assert.equal(od2.host, null);
});

test('payments list: tabs agree with their counts, test records kept apart, no signature; summary nets refunds', async () => {
  const { default: Payment } = await import('../models/payment.model.js');
  // An early test record: never went through Razorpay, no status, no date.
  await Payment.collection.insertOne({ userId: guest._id, amount: 362 });

  const s = (await call('GET', '/admin/payments/summary', adminToken)).body.data;
  for (const view of ['all', 'bookings', 'plans', 'refunded', 'owed', 'failed', 'test']) {
    const r = await call('GET', `/admin/payments?view=${view}&limit=100`, adminToken);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pagination.total, s.views[view], `tab ${view}`);
    if (view === 'test') assert.ok(r.body.data.every((p) => p.kind === 'test' && p.dateFromId));
    if (view === 'all') assert.ok(r.body.data.every((p) => p.razorpayPaymentId));
  }
  assert.ok(s.views.test >= 1);
  const all = (await call('GET', '/admin/payments?limit=100', adminToken)).body;
  assert.equal(JSON.stringify(all).includes('razorpaySignature'), false);
  const booking = all.data.find((p) => p.kind === 'booking');
  assert.ok(booking.booking && booking.booking.listing.title && booking.user.name);
  const plan = all.data.find((p) => p.kind === 'plan');
  assert.equal(plan.plan.label, 'Host plan');
  assert.equal(s.last30Days.netPaise, s.last30Days.takenPaise - s.last30Days.refundedPaise);
  assert.ok(s.last30Days.refundedPaise > 0);

  // A failed payment from the webhook has only an order id: the row still says which booking it was for.
  const withOrder = await Booking.findOne({ razorpayOrderId: { $exists: true } }).lean();
  await Payment.create({ userId: guest._id, amount: 5000, status: 'failed', razorpayOrderId: withOrder.razorpayOrderId, razorpayPaymentId: 'pay_failed_e2e', failureReason: 'declined' });
  const failed = (await call('GET', '/admin/payments?view=failed', adminToken)).body.data.find((p) => p.razorpayPaymentId === 'pay_failed_e2e');
  assert.equal(failed.kind, 'booking');
  assert.equal(failed.bookingId, String(withOrder._id));

  // Detail: what it paid for, refunds with who sent them, no signature value.
  // One an admin refunded from the payment page (the guest's own cancellation leaves no admin history).
  const refundedBooking = all.data.find((p) => p.kind === 'booking' && p.refundedAmount > 0 && p.refunds.count > 0 && p.bookingId === String(adminRefundedBookingId));
  const raw = await Payment.findById(refundedBooking._id).lean();
  const det = (await call('GET', `/admin/payments/${refundedBooking._id}`, adminToken)).body;
  assert.equal(JSON.stringify(det).includes('razorpaySignature'), false);
  if (raw.razorpaySignature) assert.equal(JSON.stringify(det).includes(raw.razorpaySignature), false);
  const d = det.data;
  assert.equal(d.kind, 'booking');
  assert.ok(d.booking.listing.title && d.booking.host && d.booking.money);
  assert.equal(d.refund.refundablePaise, raw.amount - raw.refundedAmount);
  assert.ok(d.payment.refunds.some((r) => r.by.kind === 'admin' && r.by.email === 'admin@e2e.test'));
  assert.ok(Array.isArray(d.history) && d.history.some((h) => h.action === 'payment.refund'));
  const planDet = (await call('GET', `/admin/payments/${plan._id}`, adminToken)).body.data;
  assert.equal(planDet.plan.label, 'Host plan');
  assert.equal(planDet.refund.needsBearer, false);
  const testRow = (await call('GET', '/admin/payments?view=test', adminToken)).body.data[0];
  const testDet = (await call('GET', `/admin/payments/${testRow._id}`, adminToken)).body.data;
  assert.equal(testDet.kind, 'test');
  assert.equal(testDet.refund.refundablePaise, 0);
  assert.match(testDet.refund.blockedReason, /Not a Razorpay payment/);

  // A refund Razorpay failed: not counted as refunded, owed, and can be sent again from here.
  const failedRefundPay = await Payment.create({ userId: guest._id, amount: 20000, status: 'captured', refundedAmount: 0, refundOwedPaise: 20000, razorpayPaymentId: 'pay_refund_failed_e2e', refunds: [{ refundId: 'rfnd_x', amount: 20000, status: 'failed', failedAt: new Date() }] });
  const frd = (await call('GET', `/admin/payments/${failedRefundPay._id}`, adminToken)).body.data;
  assert.equal(frd.refund.failedRefundPaise, 20000);
  assert.equal(frd.refund.owedPaise, 20000);
  assert.equal(frd.refund.refundablePaise, 20000);
  assert.equal(frd.refund.blockedReason, null);
  const owedTab = (await call('GET', '/admin/payments?view=owed', adminToken)).body.data;
  assert.ok(owedTab.some((p) => p.razorpayPaymentId === 'pay_refund_failed_e2e' && p.refundOwedPaise === 20000 && p.refunds.stuck === 1));
  // Other admin roles don't get the history.
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await call('GET', `/admin/payments/${refundedBooking._id}`, supToken)).body.data.history, null);

  // Search by the payer's phone.
  const found = (await call('GET', '/admin/payments?q=9000000002', adminToken)).body.data;
  assert.ok(found.length > 0 && found.every((p) => p.user?.phone === '9000000002'));
});

test('payouts: due equals the payout then created, a cancelled payout goes back to due, tabs agree with the summary', async () => {
  const day = (n) => new Date(Date.now() + n * DAY);
  const upBefore = (await call('GET', '/admin/payouts/upcoming', adminToken)).body.data.find((r) => String(r.hostId) === String(host._id))?.upcomingPaise || 0;
  await HostEarning.create([
    { hostId: host._id, bookingId: new mongoose.Types.ObjectId(), listingId, kind: 'booking', amountPaise: 500000, payableFrom: day(-2) },
    { hostId: host._id, bookingId: new mongoose.Types.ObjectId(), listingId, kind: 'booking', amountPaise: 300000, payableFrom: day(5) },
  ]);
  // A deleted host with a verified bank is still owed: ready to pay in the list and the summary alike.
  const goneHost = await User.create({ phone: '9000000777', name: 'Gone Host', roles: ['guest', 'host'], status: 'deleted', hostProfile: { payoutDetails: { holderName: 'GONE', accountLast4: '4321', ifsc: 'HDFC0000001', verified: true } } });
  await HostEarning.create({ hostId: goneHost._id, bookingId: new mongoose.Types.ObjectId(), listingId, kind: 'booking', amountPaise: 100000, payableFrom: day(-1) });
  let s = (await call('GET', '/admin/payouts/summary', adminToken)).body.data;
  const dueAll = (await call('GET', '/admin/payouts/due', adminToken)).body.data;
  const goneRow = dueAll.find((r) => String(r.hostId) === String(goneHost._id));
  assert.equal(goneRow.account, 'deleted');
  assert.equal(goneRow.canPay, true);
  assert.equal(s.due.ready, dueAll.filter((r) => r.canPay).length);
  assert.equal(s.due.hosts + s.due.owing, dueAll.length);
  assert.equal(s.upcoming.hosts, (await call('GET', '/admin/payouts/upcoming', adminToken)).body.data.length);
  const due = (await call('GET', '/admin/payouts/due', adminToken)).body.data.find((r) => String(r.hostId) === String(host._id));
  assert.ok(due.duePaise > 0 && due.canPay && due.account === 'active');
  assert.equal(s.due.readyPaise, dueAll.filter((r) => r.canPay).reduce((x, r) => x + r.duePaise, 0));
  const up = (await call('GET', '/admin/payouts/upcoming', adminToken)).body.data;
  assert.equal(up.find((r) => String(r.hostId) === String(host._id)).upcomingPaise, upBefore + 300000);
  assert.equal(s.upcoming.totalPaise, up.reduce((t, r) => t + r.upcomingPaise, 0));

  let r = await call('POST', '/admin/payouts', adminToken, { hostId: String(host._id) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.amountPaise, due.duePaise);
  const pid = r.body.data._id;

  s = (await call('GET', '/admin/payouts/summary', adminToken)).body.data;
  for (const status of ['pending', 'paid', 'cancelled']) {
    const list = (await call('GET', `/admin/payouts?status=${status}`, adminToken)).body;
    assert.equal(list.pagination.total, s[status].count, status);
  }
  const pending = (await call('GET', '/admin/payouts?status=pending', adminToken)).body.data.find((p) => p._id === pid);
  assert.equal(pending.waitingDays, 0);
  assert.equal(pending.bankChanged, false);
  assert.ok(pending.hostId.name && pending.createdByAdminId.email === 'admin@e2e.test');
  assert.equal(s.due.ready, 1); // only the deleted host is left to pay

  r = await call('POST', `/admin/payouts/${pid}/cancel`, adminToken, { reason: 'wrong account' });
  assert.equal(r.status, 200);
  const back = (await call('GET', '/admin/payouts/due', adminToken)).body.data.find((x) => String(x.hostId) === String(host._id));
  assert.equal(back.duePaise, due.duePaise);

  // Search by the bank reference of the earlier paid payout.
  const byRef = (await call('GET', '/admin/payouts?q=UTR0001', adminToken)).body.data;
  assert.equal(byRef.length, 1);
  assert.equal(byRef[0].reference, 'UTR0001');
});

test('KYC queue: tabs agree with the counts, failures say why, stalled attempts flagged, no identity data sent', async () => {
  const ago = (d) => new Date(Date.now() - d * DAY);
  const mismatch = await User.create({ phone: '9000000801', name: 'Face Mismatch', roles: ['guest'], aadhaar: true, face: false, faceMatchPercent: 6.9, faceUrl: 'https://example.invalid/selfie.jpg', meonKyc: { status: 'verified', completedAt: ago(1), aadhaar: { name: 'Face Mismatch', maskedAadhaar: 'XXXX9999' } } });
  const inUse = await User.create({ phone: '9000000802', name: 'In Use', roles: ['guest'], meonKyc: { status: 'failed', failureReason: 'aadhaar_in_use', lastInitiatedAt: ago(2) } });
  const stalled = await User.create({ phone: '9000000803', name: 'Stalled Link', roles: ['guest', 'host'], meonKyc: { status: 'link_generated', lastInitiatedAt: ago(5) }, createdAt: ago(10) });
  const waitingFace = await User.create({ phone: '9000000804', name: 'Waiting Face', roles: ['guest'], aadhaar: true, meonKyc: { status: 'verified', completedAt: ago(0.5) } });

  const s = (await call('GET', '/admin/kyc/summary', adminToken)).body.data;
  for (const view of ['all', 'review', 'in_progress', 'verified', 'not_started', 'hosts_unverified', 'deleted']) {
    const r = await call('GET', `/admin/kyc?view=${view}&limit=100`, adminToken);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pagination.total, s.views[view], `tab ${view}`);
  }
  assert.equal(s.views.all, s.views.review + s.views.in_progress + s.views.verified + s.views.not_started);
  assert.equal(s.views.in_progress, s.inProgress.waitingAadhaar + s.inProgress.waitingFace);
  assert.ok(s.inProgress.stalled >= 1);

  const review = (await call('GET', '/admin/kyc?view=review&limit=100', adminToken)).body.data;
  assert.equal(review.find((u) => String(u._id) === String(mismatch._id)).reason, 'face_mismatch');
  assert.equal(review.find((u) => String(u._id) === String(inUse._id)).reason, 'aadhaar_in_use');
  const prog = (await call('GET', '/admin/kyc?view=in_progress&limit=100', adminToken)).body.data;
  const st = prog.find((u) => String(u._id) === String(stalled._id));
  assert.equal(st.stalled, true);
  assert.equal(st.reason, 'aadhaar_pending');
  assert.equal(prog.find((u) => String(u._id) === String(waitingFace._id)).reason, 'face_pending');
  const hostsTab = (await call('GET', '/admin/kyc?view=hosts_unverified&limit=100', adminToken)).body.data;
  assert.ok(hostsTab.some((u) => String(u._id) === String(stalled._id)));

  const raw = JSON.stringify((await call('GET', '/admin/kyc?limit=100', adminToken)).body);
  for (const secret of ['maskedAadhaar', 'XXXX9999', 'selfie.jpg', 'faceUrl']) assert.equal(raw.includes(secret), false, secret);

  // Oldest first puts the longest-waiting attempt first.
  const oldest = (await call('GET', '/admin/kyc?view=in_progress&sort=oldest', adminToken)).body.data;
  assert.equal(String(oldest[0]._id), String(stalled._id));
  const found = (await call('GET', '/admin/kyc?q=9000000803', adminToken)).body.data;
  assert.equal(found.length, 1);

  // Every admin override outcome reads right in the queue and on the Users page.
  const row = async (id) => (await call('GET', `/admin/kyc?q=${id}`, adminToken)).body.data[0];
  const override = (id, step, status) => call('POST', `/admin/kyc/${id}/override`, adminToken, { step, status, reason: 'checked by hand' });
  assert.equal((await override(waitingFace._id, 'face', 'failed')).status, 200);
  let w = await row(waitingFace._id);
  assert.deepEqual([w.state, w.reason, w.overrides.face], ['failed', 'face_failed_admin', 'failed']);
  const usersFailed = (await call('GET', '/admin/users?view=kyc_failed&limit=100', adminToken)).body.data;
  assert.ok(usersFailed.some((u) => String(u._id) === String(waitingFace._id)), 'the Users page agrees');
  await override(waitingFace._id, 'face', 'verified');
  w = await row(waitingFace._id);
  assert.equal(w.state, 'verified');
  await override(stalled._id, 'aadhaar', 'failed');
  let x = await row(stalled._id);
  assert.deepEqual([x.state, x.reason], ['failed', 'aadhaar_failed_admin']);
  await override(stalled._id, 'aadhaar', 'verified');
  x = await row(stalled._id);
  assert.deepEqual([x.state, x.reason], ['in_progress', 'face_pending']);
  // A new selfie attempt after an admin failed the face puts the person back in progress.
  await override(waitingFace._id, 'face', 'failed');
  await User.updateOne({ _id: waitingFace._id }, { $set: { face: false, faceStartedAt: new Date(Date.now() + 1000) } });
  w = await row(waitingFace._id);
  assert.deepEqual([w.state, w.reason], ['in_progress', 'face_started']);
});

test('featured areas: admin sees what the app shows, edits, reorders and switches off; the app skips empty and switched-off areas', async () => {
  const { default: FeaturedArea } = await import('../models/featured.model.js');
  await FeaturedArea.deleteMany({});
  const goa = await Listing.create({ hostId: host._id, title: 'Beach hut', address: 'x', city: 'Panaji', state: 'Goa', pincode: '403001', pricePerNight: 2500, bedrooms: 1, maxGuests: 2, status: 'active', hostSubActiveUntil: new Date(Date.now() + 30 * DAY), location: { type: 'Point', coordinates: [73.83, 15.49] } });

  let r = await call('POST', '/admin/featured-areas', adminToken, { name: 'Nowhere', lat: 0, lng: 0, radiusKm: 3 });
  assert.equal(r.status, 422);
  r = await call('POST', '/admin/featured-areas', adminToken, { name: 'Goa', lat: 15.49, lng: 73.83, radiusKm: 5, imageUrl: 'https://evil.example/x.jpg' });
  assert.equal(r.status, 422); // only images uploaded through the console
  const pv = (await call('GET', '/admin/featured-areas/preview?lat=15.49&lng=73.83&radiusKm=5', adminToken)).body.data;
  assert.ok(pv.liveListings >= 1 && pv.appListings.some((l) => String(l._id) === String(goa._id)));
  assert.equal(pv.city, 'Panaji');

  const goaArea = (await call('POST', '/admin/featured-areas', adminToken, { name: 'Beaches of Goa', lat: 15.49, lng: 73.83, radiusKm: 5 })).body.data;
  const empty = (await call('POST', '/admin/featured-areas', adminToken, { name: 'Empty desert', lat: 27.0, lng: 70.5, radiusKm: 2 })).body.data;
  const near = (await call('POST', '/admin/featured-areas', adminToken, { name: 'North Goa', lat: 15.55, lng: 73.80, radiusKm: 10 })).body.data;

  let list = (await call('GET', '/admin/featured-areas', adminToken)).body.data;
  assert.deepEqual(list.map((a) => a.name), ['Beaches of Goa', 'Empty desert', 'North Goa']);
  const g = list.find((a) => a.name === 'Beaches of Goa');
  assert.deepEqual([g.lat, g.lng, g.radiusKm, g.inApp, g.appPosition], [15.49, 73.83, 5, true, 1]);
  assert.ok(g.overlaps.some((o) => o.name === 'North Goa'));
  assert.equal(list.find((a) => a.name === 'Empty desert').inApp, false);

  // The app's feed leaves out the empty area and keeps the admin's order.
  let feed = (await call('GET', '/featured-areas', guestToken)).body.data;
  assert.deepEqual(feed.map((a) => a.name), ['Beaches of Goa', 'North Goa']);
  assert.ok('imageUrl' in feed[0]);

  r = await call('PUT', '/admin/featured-areas/order', adminToken, { ids: [near._id, empty._id, goaArea._id] });
  assert.equal(r.status, 200);
  feed = (await call('GET', '/featured-areas', guestToken)).body.data;
  assert.deepEqual(feed.map((a) => a.name), ['North Goa', 'Beaches of Goa']);
  r = await call('PUT', '/admin/featured-areas/order', adminToken, { ids: [near._id, goaArea._id] });
  assert.equal(r.status, 409); // a stale list can't drop an area

  r = await call('PATCH', `/admin/featured-areas/${near._id}`, adminToken, { active: false, radiusKm: 8, name: 'North Goa beaches' });
  assert.equal(r.status, 200);
  feed = (await call('GET', '/featured-areas', guestToken)).body.data;
  assert.deepEqual(feed.map((a) => a.name), ['Beaches of Goa']);
  list = (await call('GET', '/admin/featured-areas', adminToken)).body.data;
  const n = list.find((a) => String(a._id) === String(near._id));
  assert.deepEqual([n.name, n.radiusKm, n.active, n.inApp], ['North Goa beaches', 8, false, false]);

  // Support admins can look but not change.
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await call('GET', '/admin/featured-areas', supToken)).status, 200);
  assert.equal((await call('DELETE', `/admin/featured-areas/${empty._id}`, supToken)).status, 403);
  assert.equal((await call('DELETE', `/admin/featured-areas/${empty._id}`, adminToken)).status, 200);
  assert.equal((await call('GET', '/admin/featured-areas', adminToken)).body.data.length, 2);
  assert.equal((await call('POST', '/admin/featured-areas', supToken, { name: 'Support try', lat: 15.49, lng: 73.83, radiusKm: 5 })).status, 403);
  // The old open create route is gone.
  assert.equal((await call('POST', '/featured-areas', adminToken, { name: 'x', location: { type: 'Point', coordinates: [1, 1] } })).status, 404);

  // An image uploaded through the console is accepted; null removes it.
  const { publicUrlFor } = await import('../config/s3Client.js');
  const img = publicUrlFor('listings/admin/abc/featured_1.png');
  r = await call('PATCH', '/admin/featured-areas/' + goaArea._id, adminToken, { imageUrl: img });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call('GET', '/featured-areas', guestToken)).body.data.find((a) => a.name === 'Beaches of Goa').imageUrl, img);
  r = await call('PATCH', '/admin/featured-areas/' + goaArea._id, adminToken, { imageUrl: publicUrlFor('listings/admin/abc/photo.png') });
  assert.equal(r.status, 422); // a listing photo, not an area image
  r = await call('PATCH', '/admin/featured-areas/' + goaArea._id, adminToken, { imageUrl: null });
  assert.equal(r.status, 200);
  assert.equal((await call('GET', '/admin/featured-areas', adminToken)).body.data.find((a) => a.name === 'Beaches of Goa').imageUrl, null);
});

test('suggested destinations: what a tap finds, issues flagged, bulk import checks first, the app gets active ones in admin order', async () => {
  const { default: Suggestion } = await import('../models/suggestion.model.js');
  await Suggestion.deleteMany({});
  // Older records have no order: the app keeps showing them newest first.
  await Suggestion.create({ place: 'Old Leh', location: { type: 'Point', coordinates: [77.58, 34.15] }, isActive: true, createdAt: new Date(Date.now() - 2 * DAY) });
  await Suggestion.create({ place: 'Bangalore**123', location: { type: 'Point', coordinates: [77.59, 12.97] }, isActive: false });

  assert.equal((await call('POST', '/admin/suggested-destinations', adminToken, { place: 'X', lat: 1, lng: 1 })).status, 422);
  assert.equal((await call('POST', '/admin/suggested-destinations', adminToken, { place: 'Goa', lat: 15.49, lng: 73.83, imageUrl: 'http://not-https.example/x.jpg' })).status, 422);
  const goa = (await call('POST', '/admin/suggested-destinations', adminToken, { place: 'Goa', lat: 15.49, lng: 73.83 })).body.data;

  const pv = (await call('GET', '/admin/suggested-destinations/preview?lat=15.49&lng=73.83', adminToken)).body.data;
  assert.ok(pv.staysOnTap >= 1 && pv.tapRadiusKm === 3);
  // The number equals what the app's search returns for a tap (no dates or guests yet).
  const search = await call('POST', '/listings/search', guestToken, { location: { latitude: 15.49, longitude: 73.83 }, guests: {} });
  assert.equal(search.status, 200, JSON.stringify(search.body));
  assert.equal(search.body.count, pv.staysOnTap);

  let list = (await call('GET', '/admin/suggested-destinations', adminToken)).body;
  assert.equal(list.tapRadiusKm, 3);
  const byName = (n) => list.data.find((d) => d.place === n);
  assert.ok(byName('Goa').staysOnTap >= 1);
  assert.ok(byName('Goa').issues.includes('no_image'));
  assert.ok(byName('Old Leh').issues.includes('no_stays_in_area'));
  assert.ok(byName('Bangalore**123').issues.includes('odd_name'));
  assert.equal(byName('Bangalore**123').appPosition, null);

  // The app (no isActive param) gets active ones only, older un-numbered first, then the new one.
  let app = (await call('GET', '/suggested-destinations?limit=100', guestToken)).body.data.map((d) => d.place);
  assert.deepEqual(app, ['Old Leh', 'Goa']);

  // Bulk: a dry run reports, nothing is added; then the real run adds only the good rows.
  const file = [
    { place: 'Manali', location: { type: 'Point', coordinates: [77.1892, 32.2396] }, imageUrl: 'https://example.com/manali.jpg' },
    { place: 'goa', lat: 15.5, lng: 73.8 },
    { place: 'Ooty', lat: 11.41, lng: 76.69 },
    { place: 'Ooty', lat: 11.41, lng: 76.69 },
    { place: 'Nowhere', lat: 0, lng: 0 },
    null,
  ];
  let r = await call('POST', '/admin/suggested-destinations/bulk?dryRun=1', adminToken, file);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.rows.map((x) => x.status), ['ok', 'duplicate', 'ok', 'duplicate', 'invalid', 'invalid']);
  assert.equal(await Suggestion.countDocuments({ place: 'Manali' }), 0);
  r = await call('POST', '/admin/suggested-destinations/bulk', adminToken, file);
  assert.equal(r.body.data.added, 2);

  list = (await call('GET', '/admin/suggested-destinations', adminToken)).body;
  const ids = list.data.map((d) => d._id);
  const manali = list.data.find((d) => d.place === 'Manali')._id;
  r = await call('PUT', '/admin/suggested-destinations/order', adminToken, { ids: [manali, ...ids.filter((id) => id !== manali)] });
  assert.equal(r.status, 200);
  app = (await call('GET', '/suggested-destinations?limit=100', guestToken)).body.data.map((d) => d.place);
  assert.equal(app[0], 'Manali');

  r = await call('PATCH', `/admin/suggested-destinations/${goa._id}`, adminToken, { isActive: false });
  assert.equal(r.status, 200);
  app = (await call('GET', '/suggested-destinations?limit=100', guestToken)).body.data.map((d) => d.place);
  assert.equal(app.includes('Goa'), false);

  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await call('GET', '/admin/suggested-destinations', supToken)).status, 200);
  assert.equal((await call('POST', '/admin/suggested-destinations', supToken, { place: 'Try', lat: 10, lng: 76 })).status, 403);
  // The old open write routes are gone.
  assert.equal((await call('POST', '/suggested-destinations', adminToken, { place: 'Old way', location: { type: 'Point', coordinates: [1, 1] } })).status, 404);
  assert.equal((await call('DELETE', `/admin/suggested-destinations/${goa._id}`, adminToken)).status, 200);
});

/* ------------------------- security: Phase 0 fixes ------------------------ */

const { default: PaymentEvent } = await import('../models/paymentEvent.model.js');
const { default: PaymentModel } = await import('../models/payment.model.js');

/** Send a webhook signed with the real webhook secret (as Razorpay, or an attacker who knows it), and wait until it's handled. */
const sendSignedWebhook = async (body, eventId) => {
  const raw = JSON.stringify(body);
  const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
  const res = await fetch(`${BASE}/payments/razorpay/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId },
    body: raw,
  });
  // The webhook replies first and works after; wait for it to finish (up to ~6 s,
  // which covers the lookups' own retries when Razorpay is "down").
  for (let i = 0; i < 60; i += 1) {
    const row = await PaymentEvent.findOne({ eventId }).lean();
    if (row && row.status !== 'received') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return res.status;
};

/** A booking for nights nobody else has, ordered by `token`. */
let nextFreeDay = 70;
const freshOrder = async (token = guestToken) => {
  const day = nextFreeDay;
  nextFreeDay += 2;
  const order = await call('POST', '/bookings/order', token, { listingId, checkInDate: ymd(day), checkOutDate: ymd(day + 1), guests: { adults: 1 } });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  return order.body;
};

/** A booking the guest has really paid for and the app has verified. */
const paidBooking = async () => {
  const order = await freshOrder();
  const paid = gateway.pay(order.orderId);
  const r = await call('POST', '/bookings/verify', guestToken, { bookingId: order.bookingId, ...paid });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { order, paid };
};

test('webhook: a signed payment.captured for a payment Razorpay never made confirms nothing', async () => {
  const order = await freshOrder();
  const status = await sendSignedWebhook({
    event: 'payment.captured',
    created_at: 2,
    payload: { payment: { entity: { id: 'pay_forged_1', order_id: order.orderId, amount: order.amount } } },
  }, 'evt_forged_unknown');
  assert.equal(status, 200);
  const b = await Booking.findById(order.bookingId).lean();
  assert.equal(b.status, 'pending_payment', 'an unknown payment must not confirm the booking');
  assert.equal(await HostEarning.countDocuments({ bookingId: b._id }), 0);
});

test('webhook: someone else\'s real payment can\'t be replayed against another order', async () => {
  const mine = await freshOrder();
  const theirs = await freshOrder(guest2Token);
  const theirPayment = gateway.pay(theirs.orderId);
  const status = await sendSignedWebhook({
    event: 'payment.captured',
    created_at: 3,
    payload: { payment: { entity: { id: theirPayment.razorpayPaymentId, order_id: mine.orderId, amount: mine.amount } } },
  }, 'evt_forged_replay');
  assert.equal(status, 200);
  const b = await Booking.findById(mine.bookingId).lean();
  assert.equal(b.status, 'pending_payment', 'a payment for another order must not confirm this booking');
});

test('webhook: a forged refund on a real, paid booking changes no totals', async () => {
  const { paid } = await paidBooking();
  const before = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.ok(before, 'the paid booking has a payment record');
  const status = await sendSignedWebhook({
    event: 'refund.processed',
    created_at: 4,
    payload: { refund: { entity: { id: 'rfnd_forged_1', payment_id: paid.razorpayPaymentId, amount: before.amount, status: 'processed' } } },
  }, 'evt_forged_refund');
  assert.equal(status, 200);
  const after = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.equal(after.refundedAmount || 0, before.refundedAmount || 0, 'a forged refund must not be counted');
  assert.equal(after.status, before.status);
});

test('webhook: a genuine refund made in the Razorpay dashboard is still counted, with Razorpay\'s amount', async () => {
  const { paid } = await paidBooking();
  // An admin refunds ₹100 in the Razorpay dashboard: Razorpay has it…
  const real = { id: 'rfnd_dashboard_1', payment_id: paid.razorpayPaymentId, amount: 10000, status: 'processed' };
  gateway.refunds.push(real);
  // …and the event claims a bigger amount; Razorpay's own amount wins.
  const status = await sendSignedWebhook({
    event: 'refund.processed',
    created_at: 5,
    payload: { refund: { entity: { ...real, amount: 999999 } } },
  }, 'evt_real_refund');
  assert.equal(status, 200);
  const p = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.equal(p.refundedAmount, 10000);
  assert.equal(p.status, 'partially_refunded');
});

test('webhook: payment.failed only marks a booking failed when Razorpay agrees', async () => {
  // Forged: Razorpay says this payment was captured, not failed.
  const ok = await freshOrder();
  const okPaid = gateway.pay(ok.orderId);
  await sendSignedWebhook({
    event: 'payment.failed',
    created_at: 6,
    payload: { payment: { entity: { id: okPaid.razorpayPaymentId, order_id: ok.orderId, error_description: 'forged' } } },
  }, 'evt_forged_failed');
  assert.equal((await Booking.findById(ok.bookingId).lean()).status, 'pending_payment');

  // Genuine: the card was declined at Razorpay.
  const bad = await freshOrder();
  gateway.payments.set('pay_declined_1', { id: 'pay_declined_1', order_id: bad.orderId, amount: bad.amount, status: 'failed' });
  await sendSignedWebhook({
    event: 'payment.failed',
    created_at: 7,
    payload: { payment: { entity: { id: 'pay_declined_1', order_id: bad.orderId, error_description: 'card declined' } } },
  }, 'evt_real_failed');
  assert.equal((await Booking.findById(bad.bookingId).lean()).status, 'failed');
});

test('webhook: when Razorpay can\'t be reached the event is kept and retried, then confirms the booking', async () => {
  const order = await freshOrder();
  const paid = gateway.pay(order.orderId);
  const realFetch = gateway.fetchPayment;
  gateway.fetchPayment = async () => { throw new Error('connect ETIMEDOUT'); }; // no statusCode: a network failure
  try {
    await sendSignedWebhook({
      event: 'payment.captured',
      created_at: 8,
      payload: { payment: { entity: { id: paid.razorpayPaymentId, order_id: order.orderId, amount: order.amount } } },
    }, 'evt_unreachable');
  } finally {
    gateway.fetchPayment = realFetch;
  }
  let row = await PaymentEvent.findOne({ eventId: 'evt_unreachable' }).lean();
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, 1);
  assert.ok(row.nextAttemptAt, 'a retry is scheduled');
  assert.equal((await Booking.findById(order.bookingId).lean()).status, 'pending_payment');

  // Razorpay is back; the expiry job's retry runs once the retry time has come.
  await PaymentEvent.updateOne({ eventId: 'evt_unreachable' }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
  const { retryFailedEvents } = await import('../controllers/webhook.controller.js');
  const result = await retryFailedEvents();
  assert.ok(result.processed >= 1);
  row = await PaymentEvent.findOne({ eventId: 'evt_unreachable' }).lean();
  assert.equal(row.status, 'processed');
  assert.equal(row.attempts, 2);
  assert.equal((await Booking.findById(order.bookingId).lean()).status, 'confirmed');
});

/** A booking's earning lines, as [kind, amount, status], to compare before and after. */
const earningState = async (bookingId) => (await HostEarning.find({ bookingId }).sort({ createdAt: 1 }).lean())
  .map((e) => [e.kind, e.amountPaise, e.status]);

test('refund failed: taken off what was refunded, kept as owed, and sending it again from the payment page replaces it', async () => {
  const { order, paid } = await paidBooking();
  let r = await call('POST', `/admin/bookings/${order.bookingId}/cancel`, adminToken, { reason: 'host unavailable' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const refund = gateway.refunds.at(-1);
  assert.equal(refund.payment_id, paid.razorpayPaymentId);
  const cancelled = await Booking.findById(order.bookingId).lean();
  const total = cancelled.refundAmountPaise;
  assert.ok(total > 0);
  const notes = cancelled.invoices.creditNotes.length;
  assert.ok(notes >= 1, 'tax is on: the refund has a credit note');
  const earningsBefore = await earningState(order.bookingId);

  // Razorpay fails the refund.
  refund.status = 'failed';
  assert.equal(await sendSignedWebhook({ event: 'refund.failed', created_at: 20, payload: { refund: { entity: { ...refund } } } }, 'evt_refund_failed_1'), 200);
  let p = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.deepEqual([p.refundedAmount, p.status, p.refundOwedPaise], [0, 'captured', total]);
  let b = await Booking.findById(order.bookingId).lean();
  assert.deepEqual([b.refundStatus, b.refundOwedPaise, b.refundAmountPaise], ['failed', total, total], 'still owed to the guest in full');
  assert.equal(b.invoices.creditNotes.length, notes);
  assert.deepEqual(await earningState(order.bookingId), earningsBefore, 'the host\'s share doesn\'t move with a failed refund');

  // The same failure again, and a refund.created that arrives late: nothing more changes.
  await sendSignedWebhook({ event: 'refund.failed', created_at: 21, payload: { refund: { entity: { ...refund } } } }, 'evt_refund_failed_2');
  await sendSignedWebhook({ event: 'refund.created', created_at: 19, payload: { refund: { entity: { ...refund, status: 'pending' } } } }, 'evt_refund_created_late');
  p = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.deepEqual([p.refundedAmount, p.status, p.refundOwedPaise], [0, 'captured', total]);

  // Admins see it as owed, and can refund it again here.
  const det = (await call('GET', `/admin/payments/${p._id}`, adminToken)).body.data;
  assert.deepEqual([det.refund.owedPaise, det.refund.refundablePaise, det.refund.blockedReason], [total, p.amount, null]);
  const summary = (await call('GET', '/admin/payments/summary', adminToken)).body.data;
  assert.ok(summary.refundsNeedingAttention >= 1);
  const bookingRow = (await call('GET', `/admin/bookings?q=${order.bookingId}`, adminToken)).body.data.find((x) => String(x._id) === String(order.bookingId));
  assert.ok(bookingRow, 'the booking is found by its id');
  assert.deepEqual([bookingRow.money.refundOwedPaise, bookingRow.money.refundStatus], [total, 'failed']);

  r = await call('POST', `/admin/payments/${p._id}/refund`, adminToken, { amount: total, reason: 'sent again', bearer: 'host' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  p = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise], [total, 0]);
  b = await Booking.findById(order.bookingId).lean();
  assert.deepEqual([b.refundStatus, b.refundOwedPaise, b.refundAmountPaise, b.platformBorneRefundPaise || 0], ['processed', 0, total, 0]);
  assert.equal(b.invoices.creditNotes.length, notes, 'sending it again issues no second credit note');
  assert.deepEqual(await earningState(order.bookingId), earningsBefore);
});

test('refund failed, then sent again from the Razorpay dashboard: counted once, and the platform still pays for it', async () => {
  const { order, paid } = await paidBooking();
  const pay = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  let r = await call('POST', `/admin/payments/${pay._id}/refund`, adminToken, { amount: 10000, reason: 'goodwill', bearer: 'platform' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const refund = gateway.refunds.at(-1);
  const b0 = await Booking.findById(order.bookingId).lean();
  assert.equal(b0.platformBorneRefundPaise, 10000);
  const hostShare = b0.pricing.settlement.hostPayoutPaise;
  assert.equal(hostShare, b0.pricing.hostPayoutPaise, 'the platform pays: the host keeps their share');
  const notes = b0.invoices.creditNotes.length;

  refund.status = 'failed';
  await sendSignedWebhook({ event: 'refund.failed', created_at: 30, payload: { refund: { entity: { ...refund } } } }, 'evt_refund_failed_3');
  let b = await Booking.findById(order.bookingId).lean();
  assert.deepEqual([b.refundOwedPaise, b.refundAmountPaise, b.platformBorneRefundPaise, b.pricing.settlement.hostPayoutPaise], [10000, 10000, 10000, hostShare]);

  // Sent again from the Razorpay dashboard: we only hear of it by webhook.
  const resend = { id: 'rfnd_dashboard_resend', payment_id: paid.razorpayPaymentId, amount: 10000, status: 'processed', created_at: Math.floor(Date.now() / 1000) };
  gateway.refunds.push(resend);
  await sendSignedWebhook({ event: 'refund.processed', created_at: 31, payload: { refund: { entity: { ...resend } } } }, 'evt_refund_resend');
  const p = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  assert.deepEqual([p.refundedAmount, p.refundOwedPaise, p.status, p.refunds.length], [10000, 0, 'partially_refunded', 2]);
  b = await Booking.findById(order.bookingId).lean();
  assert.deepEqual(
    [b.refundStatus, b.refundOwedPaise, b.refundAmountPaise, b.platformBorneRefundPaise, b.pricing.settlement.hostPayoutPaise, b.razorpayRefundId],
    ['processed', 0, 10000, 10000, hostShare, 'rfnd_dashboard_resend'],
  );
  assert.equal(b.invoices.creditNotes.length, notes, 'no second credit note');
});

test('webhook: a failed payment is recorded with who tried to pay and how much; an order that isn\'t ours gets no record', async () => {
  const bad = await freshOrder();
  gateway.payments.set('pay_declined_2', { id: 'pay_declined_2', order_id: bad.orderId, amount: bad.amount, status: 'failed' });
  await sendSignedWebhook({
    event: 'payment.failed', created_at: 40,
    payload: { payment: { entity: { id: 'pay_declined_2', order_id: bad.orderId, error_description: 'card declined' } } },
  }, 'evt_failed_recorded');
  const row = await PaymentModel.findOne({ razorpayPaymentId: 'pay_declined_2' }).lean();
  assert.deepEqual([String(row.userId), row.amount, row.status, row.failureReason], [String(guest._id), bad.amount, 'failed', 'card declined']);

  gateway.payments.set('pay_stranger_1', { id: 'pay_stranger_1', order_id: 'order_not_ours', amount: 500, status: 'failed' });
  await sendSignedWebhook({
    event: 'payment.failed', created_at: 41,
    payload: { payment: { entity: { id: 'pay_stranger_1', order_id: 'order_not_ours' } } },
  }, 'evt_failed_stranger');
  assert.equal(await PaymentModel.countDocuments({ razorpayPaymentId: 'pay_stranger_1' }), 0);
});

test('host plans: hosts with a plan now are counted once, including those only on time given by admins', async () => {
  let s = (await call('GET', '/admin/settings', adminToken)).body.data;
  const before = s.hostsOnPlan;
  assert.equal(before.total, before.bought + before.givenOnly);
  assert.ok(before.bought >= 1, 'the host bought a plan');
  const given = await User.create({ phone: '9000000990', name: 'Given Time', roles: ['guest'] });
  assert.equal((await call('POST', `/admin/users/${given._id}/grant-premium`, adminToken, { durationDays: 30, reason: 'e2e' })).status, 200);
  s = (await call('GET', '/admin/settings', adminToken)).body.data;
  assert.deepEqual(s.hostsOnPlan, { total: before.total + 1, bought: before.bought, givenOnly: before.givenOnly + 1 });
  // Per-plan counts stay for bought plans only.
  assert.equal(s.hostPlanQuotes.reduce((n, q) => n + q.activeHosts, 0) >= before.bought, true);
});

test('a refund on a plan payment that fails stays owed; sending it again adds no second credit note', async () => {
  const { default: Subscription } = await import('../models/subscription.model.js');
  const pay = await PaymentModel.findOne({ 'meta.kind': 'subscription', status: { $in: ['captured', 'partially_refunded'] } }).lean();
  assert.ok(pay, 'a paid host plan');
  let r = await call('POST', `/admin/payments/${pay._id}/refund`, adminToken, { amount: 100, reason: 'goodwill' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const refund = gateway.refunds.at(-1);
  const sub0 = await Subscription.findById(pay.meta.subscriptionId).lean();
  const notes = (sub0.creditNotes || []).length;

  refund.status = 'failed';
  await sendSignedWebhook({ event: 'refund.failed', created_at: 50, payload: { refund: { entity: { ...refund } } } }, 'evt_plan_refund_failed');
  let p = await PaymentModel.findById(pay._id).lean();
  assert.deepEqual([p.refundOwedPaise, p.refundedAmount], [100, (pay.refundedAmount || 0)]);
  let sub = await Subscription.findById(pay.meta.subscriptionId).lean();
  assert.deepEqual([sub.status, sub.refundedPaise, (sub.creditNotes || []).length], [sub0.status, sub0.refundedPaise, notes]);

  r = await call('POST', `/admin/payments/${pay._id}/refund`, adminToken, { amount: 100, reason: 'sent again' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  p = await PaymentModel.findById(pay._id).lean();
  assert.equal(p.refundOwedPaise, 0);
  sub = await Subscription.findById(pay.meta.subscriptionId).lean();
  assert.deepEqual([sub.status, sub.refundedPaise, (sub.creditNotes || []).length], [sub0.status, sub0.refundedPaise, notes]);
});

test('a failed refund paid outside Razorpay: no longer owed or refundable, flags clear, audited; booking and plan', async () => {
  // A cancelled booking whose refund failed.
  const { order, paid } = await paidBooking();
  assert.equal((await call('POST', `/admin/bookings/${order.bookingId}/cancel`, adminToken, { reason: 'host unavailable' })).status, 200);
  const refund = gateway.refunds.at(-1);
  refund.status = 'failed';
  await sendSignedWebhook({ event: 'refund.failed', created_at: 60, payload: { refund: { entity: { ...refund } } } }, 'evt_outside_failed');
  let p = await PaymentModel.findOne({ razorpayPaymentId: paid.razorpayPaymentId }).lean();
  const owed = p.refundOwedPaise;
  assert.ok(owed > 0);
  const before = await Booking.findById(order.bookingId).lean();
  const earningsBefore = await earningState(order.bookingId);

  const path = `/admin/payments/${p._id}/refund-owed/paid-outside`;
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await call('POST', path, supToken, { reference: 'UTR9', reason: 'bank transfer' })).status, 403);
  assert.equal((await call('POST', path, adminToken, { reason: 'bank transfer' })).body.code, 'reference_required');
  assert.equal((await call('POST', path, adminToken, { reference: 'UTR9' })).body.code, 'reason_required');
  let r = await call('POST', path, adminToken, { reference: 'UTR9', reason: 'card closed; paid by bank transfer', amount: owed + 1 });
  assert.deepEqual([r.status, r.body.code, r.body.owedPaise], [409, 'nothing_owed', owed]);

  r = await call('POST', path, adminToken, { reference: 'UTR9', reason: 'card closed; paid by bank transfer' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  p = await PaymentModel.findById(p._id).lean();
  assert.deepEqual([p.refundOwedPaise, p.refundedAmount], [0, owed]);
  const b = await Booking.findById(order.bookingId).lean();
  assert.deepEqual([b.refundStatus, b.refundOwedPaise, b.refundAmountPaise], ['processed', 0, before.refundAmountPaise]);
  assert.equal(b.invoices.creditNotes.length, before.invoices.creditNotes.length);
  assert.deepEqual(await earningState(order.bookingId), earningsBefore);

  // Nothing left to refund for it, and nothing flagged.
  const det = (await call('GET', `/admin/payments/${p._id}`, adminToken)).body.data;
  assert.equal(det.refund.owedPaise, 0);
  assert.equal(det.refund.refundablePaise, p.amount - owed);
  const outside = det.payment.refunds.find((x) => x.status === 'paid_outside');
  assert.deepEqual([outside.reference, outside.by.kind], ['UTR9', 'admin']);
  assert.ok(det.history.some((h) => h.action === 'payment.refund_outside' && h.detail.includes('UTR9')));
  const bd = (await call('GET', `/admin/bookings/${order.bookingId}`, adminToken)).body.data;
  assert.equal(bd.refundNeedsAttention, false);
  assert.equal((await call('POST', path, adminToken, { reference: 'UTR10', reason: 'again' })).status, 409);

  // A plan payment.
  const plan = await PaymentModel.findOne({ 'meta.kind': 'subscription', status: { $in: ['captured', 'partially_refunded'] } }).lean();
  assert.equal((await call('POST', `/admin/payments/${plan._id}/refund`, adminToken, { amount: 200, reason: 'goodwill' })).status, 200);
  const planRefund = gateway.refunds.at(-1);
  planRefund.status = 'failed';
  await sendSignedWebhook({ event: 'refund.failed', created_at: 61, payload: { refund: { entity: { ...planRefund } } } }, 'evt_outside_plan_failed');
  assert.equal((await PaymentModel.findById(plan._id).lean()).refundOwedPaise, 200);
  r = await call('POST', `/admin/payments/${plan._id}/refund-owed/paid-outside`, adminToken, { reference: 'UTR11', reason: 'paid by bank transfer' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await PaymentModel.findById(plan._id).lean()).refundOwedPaise, 0);
});

test('a listing with bookings can\'t be deleted, by its host or an admin; one with only unpaid checkouts can', async () => {
  // The main listing has paid bookings.
  let r = await call('DELETE', `/listings/me/${listingId}`, hostToken);
  assert.deepEqual([r.status, r.body.code], [409, 'listing_has_bookings']);
  r = await call('DELETE', `/listings/${listingId}`, adminToken);
  assert.deepEqual([r.status, r.body.code], [409, 'listing_has_bookings']);
  assert.ok(await Listing.exists({ _id: listingId }));

  // A listing whose only checkout was never paid: deleting is fine.
  const { insertedId: spare } = await Listing.collection.insertOne({ hostId: host._id, title: 'Spare room', status: 'paused', createdAt: new Date() });
  await Booking.collection.insertOne({ listingId: spare, guestId: guest._id, hostId: host._id, status: 'expired', createdAt: new Date() });
  r = await call('DELETE', `/listings/me/${spare}`, hostToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // A checkout still open blocks it.
  const { insertedId: other } = await Listing.collection.insertOne({ hostId: host._id, title: 'Other room', status: 'active', createdAt: new Date() });
  await Booking.collection.insertOne({ listingId: other, guestId: guest._id, hostId: host._id, status: 'pending_payment', createdAt: new Date() });
  assert.equal((await call('DELETE', `/listings/${other}`, adminToken)).status, 409);
});

test('dashboard: every booking is in exactly one group, old statuses included', async () => {
  const d = (await call('GET', '/admin/dashboard/overview', adminToken)).body.data.bookings;
  assert.equal(d.upcoming + d.completed + d.cancelled + d.unpaid, d.total);
  assert.equal(d.upcoming, await Booking.countDocuments({ status: { $in: ['confirmed', 'accepted'] } }));
  assert.ok(d.upcoming > 0 && d.cancelled > 0 && d.unpaid > 0);
  assert.equal('pending' in d || 'accepted' in d || 'rejected' in d, false);
});

test('admin listing writes and image uploads: support is refused, admins are audited', async () => {
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const before = await Listing.findById(listingId).lean();
  assert.equal((await call('POST', '/listings', supToken, { hostId: String(host._id), title: 'By support', maxGuests: 2, pricePerNight: 1000 })).status, 403);
  assert.equal((await call('PATCH', `/listings/${listingId}`, supToken, { status: 'active', title: 'Changed by support' })).status, 403);
  assert.equal((await call('DELETE', `/listings/${listingId}`, supToken)).status, 403);
  assert.equal((await call('POST', '/uploads/presign', supToken, { files: [{ contentType: 'image/jpeg' }] })).status, 403);
  const after = await Listing.findById(listingId).lean();
  assert.equal(after.title, before.title, 'support must not be able to change a listing');

  // A full admin can still edit, and the edit is in the audit log with before → after.
  const r = await call('PATCH', `/listings/${listingId}`, adminToken, { pricePerNight: Number(before.pricePerNight) + 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { default: AuditLog } = await import('../models/auditLog.model.js');
  const entry = await AuditLog.findOne({ action: 'listing.update', 'target.id': listingId }).sort({ createdAt: -1 }).lean();
  assert.ok(entry, 'listing edit must be audited');
  assert.equal(entry.payload.changes.pricePerNight.to, Number(before.pricePerNight) + 1);
  await call('PATCH', `/listings/${listingId}`, adminToken, { pricePerNight: before.pricePerNight });
});

test('wishlists: nobody can rename, delete or add to someone else\'s', async () => {
  const { default: Wishlist } = await import('../models/wishlist.model.js');
  const mine = await Wishlist.create({ name: 'guest one trips', user: guest._id });

  // Guest Two tries Guest One's wishlist.
  let r = await call('PATCH', `/wishlists/${mine._id}`, guest2Token, { name: 'hacked' });
  assert.equal(r.status, 404);
  r = await call('DELETE', `/wishlists/${mine._id}`, guest2Token);
  assert.equal(r.status, 404);
  r = await call('POST', '/wishlists/favorite', guest2Token, { wishlistId: String(mine._id), listingId: String(listingId) });
  assert.equal(r.status, 404);
  const still = await Wishlist.findById(mine._id).lean();
  assert.equal(still.name, 'guest one trips');

  // An operator object instead of an id is refused.
  r = await call('POST', '/wishlists/favorite', guest2Token, { wishlistId: String(mine._id), listingId: { $ne: null } });
  assert.equal(r.status, 404);

  // The owner still can.
  r = await call('PATCH', `/wishlists/${mine._id}`, guestToken, { name: 'renamed' });
  assert.equal(r.status, 200);
  r = await call('DELETE', `/wishlists/${mine._id}`, guestToken);
  assert.equal(r.status, 200);
});

/* ------------------------ security: Phase 1 fixes ------------------------- */

const PRIVATE_LISTING_FIELDS = ['propertyProofKey', 'registrationNumber', 'commissionPct', 'createdByAdminId', 'hostSubActiveUntil'];

test('listing pages: guests see the host\'s name only and no internal fields; the host sees their own', async () => {
  await Listing.updateOne({ _id: listingId }, { $set: { propertyProofKey: 'private/proof.pdf', registrationNumber: 'REG-123', commissionPct: 7 } });

  // Another guest opens the listing.
  let r = await call('GET', `/listings/${listingId}`, guest2Token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const seen = r.body.data.listing;
  assert.equal(typeof seen.hostId, 'object');
  assert.ok(seen.hostId.name, 'host name is shown');
  assert.equal(seen.hostId.phone, undefined, 'no host phone');
  assert.equal(seen.hostId.email, undefined, 'no host email');
  for (const f of PRIVATE_LISTING_FIELDS) assert.equal(seen[f], undefined, `no ${f}`);

  // The host opens their own listing and still sees everything.
  r = await call('GET', `/listings/${listingId}`, hostToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.listing.registrationNumber, 'REG-123');

  // Lists and recently viewed carry no internal fields either.
  r = await call('GET', '/listings', guest2Token);
  assert.equal(r.status, 200);
  const inList = r.body.data.listings.find((l) => String(l._id) === String(listingId));
  assert.ok(inList, 'the live listing is listed');
  for (const f of PRIVATE_LISTING_FIELDS) assert.equal(inList[f], undefined, `no ${f} in list`);
  r = await call('GET', '/listings/recently-viewed', guest2Token);
  assert.equal(r.status, 200);
  const viewed = r.body.data.find((x) => String(x.listing?._id) === String(listingId));
  assert.ok(viewed, 'the listing just opened is in recently viewed');
  for (const f of PRIVATE_LISTING_FIELDS) assert.equal(viewed.listing[f], undefined, `no ${f} in recently viewed`);
});

test('closing a host: admin chooses keep or cancel for upcoming stays; listings hide and come back; hosts can\'t self-delete with guests booked', async () => {
  // A second host with one live listing, so the main test host is untouched.
  const host2 = await User.create({ phone: '9000000888', name: 'Closing Host', roles: ['guest', 'host'], aadhaar: true, face: true });
  const host2Token = generateToken(host2._id, ['guest', 'host'], '');
  const far = new Date(Date.now() + 400 * DAY);
  const base = await Listing.findById(listingId).lean();
  const l2 = await Listing.create({
    hostId: host2._id, title: 'Closing Host Villa', status: 'active', pricePerNight: 1500, maxGuests: 2,
    location: base.location, city: base.city, state: base.state, address: base.address, pincode: base.pincode,
    bedrooms: base.bedrooms || 1, imageUrls: ['a.jpg'], hostSubActiveUntil: far,
  });
  const order = async (day) => {
    const o = await call('POST', '/bookings/order', guestToken, { listingId: String(l2._id), checkInDate: ymd(day), checkOutDate: ymd(day + 1), guests: { adults: 1 } });
    assert.equal(o.status, 201, JSON.stringify(o.body));
    const paid = gateway.pay(o.body.orderId);
    const v = await call('POST', '/bookings/verify', guestToken, { bookingId: o.body.bookingId, ...paid });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    return o.body.bookingId;
  };
  const booking1 = await order(90);

  // The host can't delete themselves while a guest is booked.
  let r = await call('DELETE', '/users/me', host2Token);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'host_has_active_stays');
  assert.equal((await User.findById(host2._id).lean()).status, 'active');

  // The admin sees what closing would touch, and must choose.
  r = await call('GET', `/admin/users/${host2._id}/host-impact`, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.upcoming, 1);
  assert.equal(r.body.data.liveListings, 1);
  r = await call('POST', `/admin/users/${host2._id}/suspend`, adminToken, { reason: 'checks' });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'upcoming_bookings_choice_required');
  assert.equal((await User.findById(host2._id).lean()).status, 'active', 'nothing happens without a choice');

  // Suspend, keeping the stay: listing hidden and not bookable, booking kept.
  r = await call('POST', `/admin/users/${host2._id}/suspend`, adminToken, { reason: 'checks', upcomingBookings: 'keep' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.closure.listingsHidden, 1);
  assert.equal((await Booking.findById(booking1).lean()).status, 'confirmed');
  assert.equal((await call('GET', `/listings/${l2._id}`, guest2Token)).status, 404);
  r = await call('POST', '/bookings/quote', guest2Token, { listingId: String(l2._id), checkInDate: ymd(95), checkOutDate: ymd(96), guests: { adults: 1 } });
  assert.equal(r.body.code, 'LISTING_UNAVAILABLE');
  let views = (await call('GET', '/admin/listings/summary', adminToken)).body.data.views;
  assert.ok(views.hidden_host >= 1);
  assert.equal(views.all, views.review + views.live + views.hidden_host + views.hidden_no_plan + views.paused + views.rejected + views.draft);

  // Reactivate: the listing is back.
  r = await call('POST', `/admin/users/${host2._id}/activate`, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.listingsShown, 1);
  assert.equal((await call('GET', `/listings/${l2._id}`, guest2Token)).status, 200);

  // Delete, cancelling the upcoming stay: the guest is refunded in full.
  const refundsBefore = gateway.refunds.length;
  r = await call('DELETE', `/admin/users/${host2._id}`, adminToken, { upcomingBookings: 'cancel' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.closure.cancelled, 1);
  assert.deepEqual(r.body.closure.failedToCancel, []);
  const cancelled = await Booking.findById(booking1).lean();
  assert.equal(cancelled.status, 'cancelled_by_admin');
  assert.equal(cancelled.refundAmountPaise, cancelled.amountPaise);
  assert.equal(gateway.refunds.length, refundsBefore + 1);
  assert.equal((await Listing.findById(l2._id).lean()).hostInactive, 'deleted');
  assert.equal((await call('GET', `/listings/${l2._id}`, guest2Token)).status, 404);
  views = (await call('GET', '/admin/listings/summary', adminToken)).body.data.views;
  assert.equal(views.all, views.review + views.live + views.hidden_host + views.hidden_no_plan + views.paused + views.rejected + views.draft);
});

test('closing a host through Edit user; a kept guest still sees the listing; suspend then delete hides for good; paused listings stay hidden', async () => {
  const host3 = await User.create({ phone: '9000000889', name: 'Edited Host', roles: ['guest', 'host'], aadhaar: true, face: true });
  const far = new Date(Date.now() + 400 * DAY);
  const base = await Listing.findById(listingId).lean();
  const make = (title, status) => Listing.create({
    hostId: host3._id, title, status, pricePerNight: 1500, maxGuests: 2,
    location: base.location, city: base.city, state: base.state, address: base.address, pincode: base.pincode,
    bedrooms: base.bedrooms || 1, imageUrls: ['a.jpg'], hostSubActiveUntil: far,
  });
  const live = await make('Edited Host Villa', 'active');
  const paused = await make('Edited Host Paused', 'paused');

  const o = await call('POST', '/bookings/order', guestToken, { listingId: String(live._id), checkInDate: ymd(120), checkOutDate: ymd(121), guests: { adults: 1 } });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const v = await call('POST', '/bookings/verify', guestToken, { bookingId: o.body.bookingId, ...gateway.pay(o.body.orderId) });
  assert.equal(v.status, 200, JSON.stringify(v.body));

  // PATCH status follows the same rule as the suspend endpoint.
  let r = await call('PATCH', `/admin/users/${host3._id}`, adminToken, { status: 'suspended', suspensionReason: 'checks' });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'upcoming_bookings_choice_required');
  assert.equal(r.body.impact.upcoming, 1);
  assert.equal((await User.findById(host3._id).lean()).status, 'active');
  r = await call('PATCH', `/admin/users/${host3._id}`, adminToken, { status: 'suspended', suspensionReason: 'checks', upcomingBookings: 'keep' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.closure.listingsHidden, 2, 'paused listings are marked too');
  assert.equal(r.body.closure.upcomingBookings, 'keep');

  // The guest whose stay was kept can still open the listing; others can't.
  assert.equal((await call('GET', `/listings/${live._id}`, guestToken)).status, 200);
  assert.equal((await call('GET', `/listings/${live._id}`, guest2Token)).status, 404);

  // An admin un-pausing a listing of a suspended host doesn't make it live.
  r = await call('POST', `/admin/listings/${paused._id}/activate`, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call('GET', `/listings/${paused._id}`, guest2Token)).status, 404);

  // Suspended, then deleted: the marker becomes 'deleted' and stays.
  r = await call('DELETE', `/admin/users/${host3._id}`, adminToken, { upcomingBookings: 'keep' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (const id of [live._id, paused._id]) {
    assert.equal((await Listing.findById(id).lean()).hostInactive, 'deleted');
  }
  assert.equal((await Booking.findById(o.body.bookingId).lean()).status, 'confirmed', 'kept stay survives deletion');
  r = await call('POST', `/admin/users/${host3._id}/activate`, adminToken);
  assert.notEqual(r.status, 200, 'a deleted account cannot be reactivated');
  assert.equal((await Listing.findById(live._id).lean()).hostInactive, 'deleted');
});

/* ------------------------ abuse limits and headers ------------------------ */

// As nginx would send it: the client's address is the last X-Forwarded-For entry.
const callFrom = async (ip, method, path, body, extraHeaders = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = JSON.parse(await res.text()); } catch { /* not JSON */ }
  return { status: res.status, body: json, headers: res.headers };
};

test('admin sign-in is throttled per address and email, never locked: other addresses and emails still work, successes never count', async () => {
  const bcrypt = (await import('bcryptjs')).default;
  const email = 'throttle-me@e2e.test';
  await Admin.create({ name: 'Throttle', email, password: await bcrypt.hash('Right#Pass1', 10), role: 'admin', status: 'active' });
  const attacker = '203.0.113.10';

  for (let i = 0; i < 5; i += 1) {
    const r = await callFrom(attacker, 'POST', '/admin/login', { email, password: `wrong-${i}` });
    assert.equal(r.status, 401, `attempt ${i + 1}`);
  }
  let r = await callFrom(attacker, 'POST', '/admin/login', { email, password: 'wrong-again' });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, 'too_many_requests');
  assert.match(r.body.message, /Try again in \d+ minutes?\./);
  assert.ok(r.body.retryAfterSeconds > 0);
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  // Even the right password waits from that address…
  r = await callFrom(attacker, 'POST', '/admin/login', { email, password: 'Right#Pass1' });
  assert.equal(r.status, 429);

  // …but the real admin, elsewhere, is not locked out.
  r = await callFrom('198.51.100.20', 'POST', '/admin/login', { email, password: 'Right#Pass1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // And the attacker's address can still try other accounts (until the per-address cap).
  r = await callFrom(attacker, 'POST', '/admin/login', { email: 'someone-else@e2e.test', password: 'x' });
  assert.equal(r.status, 401);

  // Successful sign-ins never count towards the limit.
  for (let i = 0; i < 8; i += 1) {
    r = await callFrom('198.51.100.21', 'POST', '/admin/login', { email, password: 'Right#Pass1' });
    assert.equal(r.status, 200, `success ${i + 1}`);
  }
});

test('OTP: one number gets at most 5 SMS per 15 minutes, whatever way it is written', async () => {
  const before = smsSent.length;
  const forms = ['9876501234', '+91 98765 01234', '09876501234', '919876501234', '98765-01234'];
  for (const [i, phone] of forms.entries()) {
    const r = await callFrom(`192.0.2.${i + 1}`, 'POST', '/auth/otp', { phone });
    assert.equal(r.status, 200, `${phone}: ${JSON.stringify(r.body)}`);
  }
  const r = await callFrom('192.0.2.99', 'POST', '/auth/otp', { phone: '+919876501234' });
  assert.equal(r.status, 429, 'the 6th, from a different address and format, is refused');
  assert.equal(r.body.code, 'too_many_requests');
  assert.equal(r.body.message, undefined, 'no English message, so the app shows its own translated text');
  assert.match(r.body.detail, /Try again in/);
  assert.equal(smsSent.length - before, 5);
});

test('OTP: 10 parallel wrong guesses get at most 5 checks, and then even the right code is refused', async () => {
  const phone = '9876502345';
  let r = await callFrom('192.0.2.50', 'POST', '/auth/otp', { phone });
  assert.equal(r.status, 200);
  const { sessionId } = r.body.data;
  const realOtp = smsSent.at(-1).otp;
  assert.match(realOtp, /^\d{6}$/);
  const wrong = realOtp === '000000' ? '111111' : '000000';

  const results = await Promise.all(Array.from({ length: 10 }, () =>
    callFrom('192.0.2.50', 'POST', '/auth/otp/verify', { sessionId, phone, otp: wrong })));
  const checked = results.filter((x) => x.body?.message === 'otp_incorrect').length;
  assert.ok(checked <= 5, `${checked} guesses were checked`);
  assert.ok(results.every((x) => x.body?.message === 'otp_incorrect' || x.status === 429 || String(x.body?.message).startsWith('session_not_pending')));

  r = await callFrom('192.0.2.50', 'POST', '/auth/otp/verify', { sessionId, phone, otp: realOtp });
  assert.notEqual(r.status, 200, 'the session is spent');
});

test('OTP: any written form of a number reaches the same session and account; bad numbers are refused without SMS', async () => {
  const sent = smsSent.length;
  let r = await callFrom('192.0.2.60', 'POST', '/auth/otp', { phone: '12345' });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'invalid_phone');
  assert.equal(smsSent.length, sent, 'no SMS for a bad number');

  r = await callFrom('192.0.2.60', 'POST', '/auth/otp', { phone: '+91 98765 03456' });
  assert.equal(r.status, 200);
  assert.equal(smsSent.at(-1).mobile, '9876503456', 'SMS goes to the normalised number');
  const { sessionId } = r.body.data;
  r = await callFrom('192.0.2.60', 'POST', '/auth/otp/verify', { sessionId, phone: '09876503456', otp: smsSent.at(-1).otp });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.isNew, true);
  r = await callFrom('192.0.2.60', 'POST', '/auth/register', { sessionId, phone: '919876503456', name: 'Form Test', dateOfBirth: '1990-01-01', email: 'form-test@e2e.test' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.user.phone, '9876503456', 'stored as 10 digits');
});

test('OTP: the store-review number signs in with its fixed code and sends no SMS', async () => {
  const sent = smsSent.length;
  let r = await callFrom('192.0.2.70', 'POST', '/auth/otp', { phone: '1234567890' });
  assert.equal(r.status, 200);
  assert.equal(smsSent.length, sent);
  r = await callFrom('192.0.2.70', 'POST', '/auth/otp/verify', { sessionId: r.body.data.sessionId, phone: '1234567890', otp: '123456' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('unexpected errors say only "internal_error"; bad input gets a clear 4xx', async () => {
  // A malformed id reaches a database call that throws: before, the driver's
  // own text ("input must be a 24 character hex string…") went to the client.
  let r = await call('GET', '/feedbacks/not-an-id/average', guestToken);
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { code: 'internal_error', message: 'internal_error' });
  r = await call('GET', '/admin/users/summary?sort[$where]=1', adminToken);
  assert.ok(!/hex string|Cast|mongo|BSON|at \w+ \(/i.test(r.text), r.text.slice(0, 200));

  // Not JSON at all: a 400 that says so, not a 500.
  const res = await fetch(`${BASE}/bookings/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestToken}` },
    body: '{"listingId": ',
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'invalid_json');
});

test('security headers on; local development origins refused unless NODE_ENV is development', async () => {
  let r = await callFrom('192.0.2.200', 'GET', '/subscriptions/plan');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.headers.get('strict-transport-security'));
  assert.equal(r.headers.get('x-powered-by'), null);

  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5500', 'http://192.168.0.157:9000']) {
    r = await callFrom('192.0.2.201', 'GET', '/subscriptions/plan', undefined, { Origin: origin });
    assert.equal(r.headers.get('access-control-allow-origin'), null, origin);
  }
  r = await callFrom('192.0.2.202', 'GET', '/subscriptions/plan', undefined, { Origin: 'https://stay-finder-admin-panel.netlify.app' });
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://stay-finder-admin-panel.netlify.app');
});

/* ------------------------- admin accounts and sessions ------------------------ */
// Moved here from manual checks. Each test uses its own admins and its own
// address, so the suite's main admin is never signed out and sign-in limits
// don't add up across tests.

const asAdmin = (ip, method, path, token, body) =>
  callFrom(ip, method, path, body, token ? { Authorization: `Bearer ${token}` } : {});

test('admin sessions: a password change or "sign out everywhere" ends the other sessions; suspension wins', async () => {
  const bcrypt = (await import('bcryptjs')).default;
  const ip = '192.0.2.150';
  const email = 'sessions@e2e.test';
  await Admin.create({ name: 'Sessions', email, password: await bcrypt.hash('First#Pass1', 10), role: 'super_admin', status: 'active' });
  const other = await Admin.create({ name: 'Other', email: 'other-sessions@e2e.test', password: await bcrypt.hash('Other#Pass1', 10), role: 'admin', status: 'active' });

  // Tokens made before sessions had versions still work (the suite's own admin token is one).
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', adminToken)).status, 200);

  let r = await asAdmin(ip, 'POST', '/admin/login', null, { email, password: 'First#Pass1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal('tokenVersion' in r.body.data.admin, false);
  const deviceA = r.body.data.token;
  r = await asAdmin(ip, 'POST', '/admin/login', null, { email: email.toUpperCase(), password: 'First#Pass1' });
  assert.equal(r.status, 200, 'the email is matched in any letter case');
  const deviceB = r.body.data.token;

  // Password changes need the current password; refusals don't sign anyone out.
  r = await asAdmin(ip, 'PATCH', '/admin/me', deviceA, { password: 'NewPass#123', currentPassword: 'wrong' });
  assert.deepEqual([r.status, r.body.code], [422, 'wrong_password']);
  r = await asAdmin(ip, 'PATCH', '/admin/me', deviceA, { password: 'NewPass#123' });
  assert.deepEqual([r.status, r.body.code], [422, 'wrong_password']);
  r = await asAdmin(ip, 'PATCH', '/admin/me', deviceA, { password: 'short', currentPassword: 'First#Pass1' });
  assert.deepEqual([r.status, r.body.code], [422, 'weak_password']);
  r = await asAdmin(ip, 'PATCH', '/admin/me', deviceA, { password: 'First#Pass1', currentPassword: 'First#Pass1' });
  assert.deepEqual([r.status, r.body.code], [422, 'same_password']);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', deviceB)).status, 200);

  // Name and phone save without a password.
  r = await asAdmin(ip, 'PATCH', '/admin/me', deviceA, { name: 'Sessions Admin', phone: '' });
  assert.equal(r.status, 200);
  assert.equal(r.body.token, undefined);

  // The right password: this browser gets a new token, every other session ends.
  r = await asAdmin(ip, 'PATCH', '/admin/me', deviceA, { password: 'NewPass#123', currentPassword: 'First#Pass1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const deviceA2 = r.body.token;
  assert.ok(deviceA2 && r.body.data.passwordChangedAt);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', deviceA2)).status, 200);
  r = await asAdmin(ip, 'GET', '/admin/me', deviceB);
  assert.deepEqual([r.status, r.body.code], [401, 'session_revoked']);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', deviceA)).status, 401);
  assert.equal((await asAdmin(ip, 'POST', '/admin/login', null, { email, password: 'First#Pass1' })).status, 401);
  r = await asAdmin(ip, 'POST', '/admin/login', null, { email, password: 'NewPass#123' });
  assert.equal(r.status, 200);
  const deviceC = r.body.data.token;

  // Sign out everywhere else.
  r = await asAdmin(ip, 'POST', '/admin/me/sign-out-everywhere', deviceA2);
  assert.equal(r.status, 200);
  const deviceA3 = r.body.data.token;
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', deviceA3)).status, 200);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', deviceC)).status, 401);

  // A super admin resetting someone's password signs them out; not your own from here.
  r = await asAdmin(ip, 'POST', '/admin/login', null, { email: 'other-sessions@e2e.test', password: 'Other#Pass1' });
  const otherToken = r.body.data.token;
  r = await asAdmin(ip, 'PATCH', `/admin/admins/${other._id}`, deviceA3, { password: 'Reset#Pass99' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal('tokenVersion' in r.body.data, false);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', otherToken)).status, 401);
  const self = await Admin.findOne({ email }).lean();
  r = await asAdmin(ip, 'PATCH', `/admin/admins/${self._id}`, deviceA3, { password: 'Another#Pass1' });
  assert.deepEqual([r.status, r.body.code], [409, 'self_change']);

  // Suspension wins over a valid session and the right password.
  r = await asAdmin(ip, 'POST', '/admin/login', null, { email: 'other-sessions@e2e.test', password: 'Reset#Pass99' });
  const otherAgain = r.body.data.token;
  await asAdmin(ip, 'PATCH', `/admin/admins/${other._id}`, deviceA3, { status: 'suspended', reason: 'test' });
  assert.equal((await asAdmin(ip, 'POST', '/admin/login', null, { email: 'other-sessions@e2e.test', password: 'Reset#Pass99' })).status, 403);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', otherAgain)).status, 403);

  // The audit log has the password change and the sign-out, never the password.
  r = await asAdmin(ip, 'GET', '/admin/audit-logs?category=admins&limit=50', deviceA3);
  assert.ok(r.body.data.some((e) => e.action === 'admin.sessions_revoked'));
  assert.ok(r.body.data.some((e) => e.action === 'admin.self.update' && e.payload.fields.includes('password')));
  assert.ok(!/NewPass#123|Reset#Pass99/.test(JSON.stringify(r.body.data)));
});

test('admin management: no changing your own role or status, no duplicate emails, audited without passwords, plain admins refused', async () => {
  const bcrypt = (await import('bcryptjs')).default;
  const ip = '192.0.2.151';
  const boss = await Admin.create({ name: 'Boss', email: 'boss@e2e.test', password: await bcrypt.hash('Boss#Pass1', 10), role: 'super_admin', status: 'active' });
  const peer = await Admin.create({ name: 'Peer', email: 'peer@e2e.test', password: await bcrypt.hash('Peer#Pass1', 10), role: 'super_admin', status: 'active' });
  const ops = await Admin.create({ name: 'Ops', email: 'ops@e2e.test', password: await bcrypt.hash('Ops#Pass1', 10), role: 'admin', status: 'active' });
  const me = (await asAdmin(ip, 'POST', '/admin/login', null, { email: 'boss@e2e.test', password: 'Boss#Pass1' })).body.data.token;
  const opsToken = (await asAdmin(ip, 'POST', '/admin/login', null, { email: 'ops@e2e.test', password: 'Ops#Pass1' })).body.data.token;

  let r = await asAdmin(ip, 'GET', '/admin/admins/summary', me);
  assert.equal(r.status, 200);
  assert.ok(r.body.data.byRole.super_admin.active >= 2);
  r = await asAdmin(ip, 'GET', '/admin/admins', me);
  assert.equal(r.body.data[0].role, 'super_admin');
  assert.ok(r.body.data.every((a) => !('password' in a)));

  for (const change of [{ role: 'admin' }, { status: 'suspended' }]) {
    r = await asAdmin(ip, 'PATCH', `/admin/admins/${boss._id}`, me, change);
    assert.deepEqual([r.status, r.body.code], [409, 'self_change'], JSON.stringify(change));
  }
  r = await asAdmin(ip, 'DELETE', `/admin/admins/${boss._id}`, me);
  assert.deepEqual([r.status, r.body.code], [409, 'self_change']);
  assert.equal((await asAdmin(ip, 'PATCH', `/admin/admins/${boss._id}`, me, { name: 'Boss', phone: '+91 98450 11111' })).status, 200);

  r = await asAdmin(ip, 'POST', '/admin/admins', me, { email: 'OPS@e2e.test', password: 'Abcdefgh1!', name: 'Dup', role: 'support' });
  assert.deepEqual([r.status, r.body.code], [409, 'admin_exists']);
  r = await asAdmin(ip, 'POST', '/admin/admins', me, { email: 'new@e2e.test', password: 'short', name: 'New', role: 'support' });
  assert.deepEqual([r.status, r.body.code], [422, 'weak_password']);
  r = await asAdmin(ip, 'POST', '/admin/admins', me, { email: '  New.Person@e2e.test ', password: 'Abcdefgh1!', name: 'New Person', role: 'support' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.email, 'New.Person@e2e.test');
  assert.equal(r.body.data.password, undefined);
  const newId = r.body.data._id;

  r = await asAdmin(ip, 'PATCH', `/admin/admins/${newId}`, me, { role: 'admin', password: 'Zyxwvut9#k', reason: 'Promoted' });
  assert.equal(r.status, 200);
  r = await asAdmin(ip, 'GET', `/admin/audit-logs?action=admin.update&targetId=${newId}`, me);
  const entry = r.body.data[0];
  assert.deepEqual([entry.payload.changes.role.from, entry.payload.changes.role.to, entry.payload.passwordReset], ['support', 'admin', true]);
  assert.ok(!JSON.stringify(entry.payload).includes('Zyxwvut9'));

  // The other super admin can be demoted while you are still one, and back.
  assert.equal((await asAdmin(ip, 'PATCH', `/admin/admins/${peer._id}`, me, { role: 'admin' })).status, 200);
  assert.equal((await asAdmin(ip, 'PATCH', `/admin/admins/${peer._id}`, me, { role: 'super_admin' })).status, 200);

  // Suspending stops an open session at once; reactivating restores it.
  assert.equal((await asAdmin(ip, 'PATCH', `/admin/admins/${ops._id}`, me, { status: 'suspended', reason: 'Laptop lost' })).status, 200);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', opsToken)).status, 403);
  assert.equal((await asAdmin(ip, 'PATCH', `/admin/admins/${ops._id}`, me, { status: 'active' })).status, 200);
  assert.equal((await asAdmin(ip, 'GET', '/admin/me', opsToken)).status, 200);

  // A plain admin can't manage admins.
  assert.equal((await asAdmin(ip, 'GET', '/admin/admins', opsToken)).status, 403);
  assert.equal((await asAdmin(ip, 'GET', '/admin/admins/summary', opsToken)).status, 403);
  assert.equal((await asAdmin(ip, 'PATCH', `/admin/admins/${peer._id}`, opsToken, { role: 'admin' })).status, 403);

  // Removed admins keep their audit history, labelled.
  assert.equal((await asAdmin(ip, 'DELETE', `/admin/admins/${newId}`, me)).status, 200);
  r = await asAdmin(ip, 'GET', `/admin/audit-logs?targetId=${newId}`, me);
  assert.ok(r.body.data.length >= 3 && r.body.data.every((e) => e.targetLabel));
});

/* --------------------------- cancellation policies --------------------------- */

test('cancellation policies: admin edits the rules and refund check-in time; quotes, orders and the listing show them; bookings keep theirs', async () => {
  const { default: PlatformSettings } = await import('../models/platformSettings.model.js');
  const { default: settingsService } = await import('../services/settings.service.js');
  // Settings saved before this existed (as on the live server) have no cancellation section.
  await PlatformSettings.collection.updateOne({ key: 'platform' }, { $unset: { cancellation: '' } });
  settingsService.clearCache();

  let s = (await call('GET', '/admin/settings', adminToken)).body.data.settings.cancellation;
  assert.equal(s.checkInTimeIst, '12:00');
  assert.deepEqual(s.policies.strict, [{ hoursBefore: 168, refundPct: 50 }, { hoursBefore: 0, refundPct: 0 }]);
  let pub = await call('GET', '/cancellation-policies');
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.body.data.policies.map((p) => p.id), ['flexible', 'moderate', 'strict']);

  // The listing is 'strict'. A booking made now keeps today's terms.
  const day = nextFreeDay; nextFreeDay += 2;
  const stay = { listingId, checkInDate: ymd(day), checkOutDate: ymd(day + 1), guests: { adults: 1 } };
  const before = await call('POST', '/bookings/quote', guestToken, stay);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  const checkInAt = new Date(`${ymd(day)}T06:30:00.000Z`).toISOString(); // 12:00 India time
  assert.equal(new Date(before.body.cancellation.checkInAt).toISOString(), checkInAt);
  assert.deepEqual(before.body.cancellation.deadlines.map((d) => [new Date(d.until).toISOString(), d.refundPct]), [
    [new Date(Date.parse(checkInAt) - 168 * 3600e3).toISOString(), 50],
  ]);
  const order = await call('POST', '/bookings/order', guestToken, stay);
  assert.equal(order.status, 201, JSON.stringify(order.body));
  assert.deepEqual(order.body.cancellation.rules, s.policies.strict);
  const v = await call('POST', '/bookings/verify', guestToken, { bookingId: order.body.bookingId, ...gateway.pay(order.body.orderId) });
  assert.equal(v.status, 200);

  // Only super admins change them, and nonsense is refused.
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await call('PATCH', '/admin/settings', supToken, { cancellation: { checkInTimeIst: '10:00' } })).status, 403);
  for (const bad of [
    { checkInTimeIst: '25:00' },
    { policies: { lenient: [{ hoursBefore: 0, refundPct: 100 }] } },
    { policies: { strict: [{ hoursBefore: 24, refundPct: 20 }, { hoursBefore: 168, refundPct: 10 }] } },
  ]) {
    const r = await call('PATCH', '/admin/settings', adminToken, { cancellation: bad });
    assert.equal(r.status, 422, JSON.stringify(bad));
  }

  // A super admin makes strict more generous and moves the time to 14:00.
  const r = await call('PATCH', '/admin/settings', adminToken, { cancellation: { checkInTimeIst: '14:00', policies: { strict: [{ hoursBefore: 0, refundPct: 0 }, { hoursBefore: 72, refundPct: 100 }] } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  s = r.body.data.settings.cancellation;
  assert.deepEqual([s.checkInTimeIst, s.policies.strict], ['14:00', [{ hoursBefore: 72, refundPct: 100 }, { hoursBefore: 0, refundPct: 0 }]]);
  assert.equal((await call('GET', '/admin/audit-logs?action=settings.update&limit=1', adminToken)).body.data[0].payload.changed['cancellation.checkInTimeIst'], '14:00');
  pub = await call('GET', '/cancellation-policies');
  assert.deepEqual(pub.body.data.policies.find((p) => p.id === 'strict').rules, s.policies.strict);
  const listing = (await call('GET', `/listings/${listingId}`, guestToken)).body.data;
  assert.deepEqual(listing.cancellationTerms, { policy: 'strict', checkInTimeIst: '14:00', rules: s.policies.strict });
  const after = await call('POST', '/bookings/quote', guestToken, { ...stay, checkInDate: ymd(day + 2), checkOutDate: ymd(day + 3) });
  assert.equal(new Date(after.body.cancellation.checkInAt).toISOString(), new Date(`${ymd(day + 2)}T08:30:00.000Z`).toISOString());
  assert.deepEqual(after.body.cancellation.deadlines.map((d) => d.refundPct), [100]);

  // The booking made earlier keeps its own terms.
  const mine = (await call('GET', `/bookings/${order.body.bookingId}`, guestToken)).body.data;
  assert.deepEqual([mine.cancellation.checkInTimeIst, mine.cancellation.rules], ['12:00', [{ hoursBefore: 168, refundPct: 50 }, { hoursBefore: 0, refundPct: 0 }]]);
  assert.equal(mine.cancellationTerms, undefined);
  const preview = (await call('GET', `/bookings/${order.body.bookingId}/cancel-preview`, guestToken)).body;
  assert.deepEqual(preview.cancellation.rules, mine.cancellation.rules);
  // …and its refund: 50% under its own (old strict) terms, not 100% under the new ones.
  const b1 = await Booking.findById(order.body.bookingId).lean();
  assert.equal(preview.refundAmount, Math.floor(b1.subtotalPaise * 0.5) + Math.floor(b1.taxPaise * 0.5));
  assert.ok(preview.refundAmount < preview.amountPaid);
  // The admin booking page shows and previews the same stored terms.
  const adminView = (await call('GET', `/admin/bookings/${order.body.bookingId}`, adminToken)).body.data;
  assert.deepEqual([adminView.cancellationTerms.checkInTimeIst, adminView.cancellationTerms.rules], ['12:00', mine.cancellation.rules]);
  assert.deepEqual([adminView.cancel.options.policy.refundPaise, adminView.cancel.options.policy.refundFraction], [preview.refundAmount, 0.5]);

  // A booking made after the change gets the new terms: a full refund, and that is what is sent.
  const later = { listingId, checkInDate: ymd(day + 4), checkOutDate: ymd(day + 5), guests: { adults: 1 } };
  nextFreeDay = Math.max(nextFreeDay, day + 6);
  const o2 = await call('POST', '/bookings/order', guestToken, later);
  assert.equal(o2.status, 201, JSON.stringify(o2.body));
  assert.deepEqual(o2.body.cancellation.rules, s.policies.strict);
  assert.equal((await call('POST', '/bookings/verify', guestToken, { bookingId: o2.body.bookingId, ...gateway.pay(o2.body.orderId) })).status, 200);
  const p2 = (await call('GET', `/bookings/${o2.body.bookingId}/cancel-preview`, guestToken)).body;
  assert.equal(p2.refundAmount, p2.amountPaid);
  const refundsBefore = gateway.refunds.length;
  const c2 = await call('POST', `/bookings/${o2.body.bookingId}/cancel`, guestToken, { reason: 'plans changed' });
  assert.equal(c2.status, 200, JSON.stringify(c2.body));
  assert.equal(gateway.refunds.length, refundsBefore + 1);
  assert.equal(gateway.refunds.at(-1).amount, p2.amountPaid);

  // Back to the built-in rules for anything after this test.
  await PlatformSettings.collection.updateOne({ key: 'platform' }, { $unset: { cancellation: '' } });
  settingsService.clearCache();
});

/* ------------------------------ top bar: search ------------------------------ */

test('admin search: users by name, phone (any format), email or id; bookings and payments by id; deleted users by their old details; allowlisted fields', async () => {
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const search = async (q, token = supToken) => {
    const r = await call('GET', `/admin/search?q=${encodeURIComponent(q)}`, token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.data;
  };

  assert.equal((await call('GET', '/admin/search?q=Guest')).status, 401);
  let r = await search('G');
  assert.deepEqual([r.users, r.listings, r.bookings, r.payments].map((x) => x.length), [0, 0, 0, 0], 'too short');

  r = await search('Guest One');
  assert.ok(r.users.some((u) => String(u._id) === String(guest._id)));
  r = await search('+91 90000 00002');
  assert.ok(r.users.some((u) => String(u._id) === String(guest._id)), 'a phone typed with +91 and spaces');
  r = await search(String(guest._id));
  assert.equal(String(r.users[0]._id), String(guest._id));
  assert.ok(r.bookings.length > 0, 'the guest\'s bookings come with them');

  const booking = await Booking.findOne({ razorpayPaymentId: { $exists: true } }).lean();
  r = await search(String(booking._id));
  assert.equal(String(r.bookings[0]._id), String(booking._id));
  assert.ok(r.bookings[0].listing.title);
  r = await search(booking.razorpayPaymentId);
  assert.ok(r.payments.some((p) => p.razorpayPaymentId === booking.razorpayPaymentId));

  r = await search('Asha');
  assert.ok(r.listings.length > 0 || r.users.length > 0);
  r = await search('9000000501');
  assert.ok(r.users.some((u) => u.name === 'Gone Host' && u.status === 'deleted' && u.phone === '9000000501'), 'deleted account found by its original phone');

  // Regex characters are taken literally, and nothing private comes back.
  assert.equal((await call('GET', `/admin/search?q=${encodeURIComponent('(.*')}`, supToken)).status, 200);
  const text = JSON.stringify(await search('Guest'));
  assert.ok(!/razorpaySignature|password|panEnc|accountNumber|tokenVersion/.test(text));
  assert.ok((await search('Guest')).users.length <= 5);
});

/* --------------------------- top bar: what needs attention ------------------- */

test('admin bell: each count is the same as the count on the page it links to', async () => {
  const sup = await Admin.findOne({ role: 'support' });
  const supToken = jwt.sign({ userId: sup._id, userRoles: 'admin', email: sup.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  // Something in each queue.
  await Listing.collection.insertOne({ hostId: host._id, title: 'Waiting for review', status: 'pending_review', createdAt: new Date() });
  await User.create({ phone: '9000000778', name: 'Failed KYC', roles: ['guest'], meonKyc: { status: 'failed' } });

  const r = await call('GET', '/admin/attention', supToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const items = Object.fromEntries(r.body.data.items.map((i) => [i.key, i]));
  const [listings, kyc, payments, payouts] = await Promise.all([
    call('GET', '/admin/listings/summary', adminToken),
    call('GET', '/admin/kyc/summary', adminToken),
    call('GET', '/admin/payments/summary', adminToken),
    call('GET', '/admin/payouts/summary', adminToken),
  ]);
  const expected = {
    listings_review: listings.body.data.views.review,
    kyc_review: kyc.body.data.views.review,
    refunds_owed: payments.body.data.views.owed,
    payouts_ready: payouts.body.data.due.ready,
    payouts_waiting: payouts.body.data.pending.count,
  };
  for (const [key, count] of Object.entries(expected)) {
    assert.equal(items[key]?.count || 0, count, key);
  }
  assert.ok(expected.listings_review >= 1 && expected.kyc_review >= 1);
  assert.equal(items.listings_review.href, '/listings?view=review');
  assert.equal(r.body.data.total, r.body.data.items.reduce((s, i) => s + i.count, 0));
  assert.ok(r.body.data.items.every((i) => i.count > 0), 'only what is waiting');
});
