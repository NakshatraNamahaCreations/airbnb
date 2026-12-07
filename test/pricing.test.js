/**
 * Tests for the booking money breakdown (GST, commission, TDS, TCS).
 * The worked examples match the plan: ₹2,000 a night × 2 nights, 10% commission.
 *
 * Run:  npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { default: pricing } = await import('../services/pricing.service.js');

const settings = (taxEnabled = true, over = {}) => ({
  commission: { defaultPct: 10, minPct: 0, maxPct: 50 },
  tax: {
    enabled: taxEnabled,
    commissionGstPct: 18,
    tdsPct: 0.1,
    tcsPct: 0.5,
    stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: null, ratePct: 18 }],
    ...over,
  },
});

const base = { nightlyPricePaise: 200000, nights: 2, commissionPct: 10 };

/** Every rupee the guest pays is either the host's or the platform's. */
const balances = (q) => assert.equal(q.hostPayoutPaise + q.platformRetainsPaise, q.guestTotalPaise);

test('unregistered host: guest pays ₹4,200, host gets ₹3,524, platform keeps the stay GST', () => {
  const q = pricing.quote({ ...base, hostGstRegistered: false, settings: settings() });
  assert.equal(q.subtotalPaise, 400000);
  assert.equal(q.stayGstRatePct, 5);
  assert.equal(q.stayGstPaise, 20000);
  assert.equal(q.guestTotalPaise, 420000);
  assert.equal(q.gstLiability, 'platform');
  assert.equal(q.commissionPaise, 40000);
  assert.equal(q.commissionGstPaise, 7200);
  assert.equal(q.tdsPaise, 400);
  assert.equal(q.tcsPaise, 0);
  assert.equal(q.stayGstToHostPaise, 0);
  assert.equal(q.hostPayoutPaise, 352400);
  assert.equal(q.platformRetainsPaise, 67600); // 200 GST + 400 commission + 72 GST + 4 TDS
  balances(q);
});

test('GST-registered host: stay GST passed on, 0.5% TCS deducted, host gets ₹3,704', () => {
  const q = pricing.quote({ ...base, hostGstRegistered: true, settings: settings() });
  assert.equal(q.gstLiability, 'host');
  assert.equal(q.stayGstToHostPaise, 20000);
  assert.equal(q.tcsPaise, 2000);
  assert.equal(q.hostPayoutPaise, 370400);
  balances(q);
});

test('tax switched off: guest pays the room price only, only commission is taken', () => {
  const q = pricing.quote({ ...base, hostGstRegistered: true, settings: settings(false) });
  assert.equal(q.stayGstPaise, 0);
  assert.equal(q.guestTotalPaise, 400000);
  assert.equal(q.gstLiability, 'none');
  assert.equal(q.commissionGstPaise, 0);
  assert.equal(q.tdsPaise, 0);
  assert.equal(q.tcsPaise, 0);
  assert.equal(q.hostPayoutPaise, 360000);
  balances(q);
});

test('stay GST slab edge: ₹7,500 a night is 5%, ₹7,500.01 is 18%', () => {
  const s = settings();
  assert.equal(pricing.stayGstRatePct(750000, s), 5);
  assert.equal(pricing.stayGstRatePct(750001, s), 18);
  const q = pricing.quote({ nightlyPricePaise: 800000, nights: 1, commissionPct: 10, hostGstRegistered: false, settings: s });
  assert.equal(q.stayGstPaise, 144000);
});

test('slab follows the nightly price, not the total of a long stay', () => {
  const q = pricing.quote({ nightlyPricePaise: 300000, nights: 10, commissionPct: 10, hostGstRegistered: false, settings: settings() });
  assert.equal(q.subtotalPaise, 3000000); // ₹30,000 total
  assert.equal(q.stayGstRatePct, 5);
});

test('commission: the listing override wins, then the host override, then the default', () => {
  const s = settings();
  assert.equal(pricing.resolveCommissionPct({ listing: { commissionPct: 8 }, host: { hostProfile: { commissionPct: 12 } }, settings: s }), 8);
  assert.equal(pricing.resolveCommissionPct({ listing: {}, host: { hostProfile: { commissionPct: 12 } }, settings: s }), 12);
  assert.equal(pricing.resolveCommissionPct({ listing: {}, host: { hostProfile: {} }, settings: s }), 10);
  assert.equal(pricing.resolveCommissionPct({ listing: { commissionPct: 0 }, host: {}, settings: s }), 0); // 0% is a real override
});

test('rounding: every line is whole paise and the totals still balance', () => {
  const q = pricing.quote({ nightlyPricePaise: 133333, nights: 3, commissionPct: 12.5, hostGstRegistered: true, settings: settings() });
  for (const k of ['stayGstPaise', 'commissionPaise', 'commissionGstPaise', 'tdsPaise', 'tcsPaise', 'hostPayoutPaise', 'platformRetainsPaise']) {
    assert.ok(Number.isInteger(q[k]), `${k} = ${q[k]}`);
  }
  balances(q);
});

test('a free night or a 0% commission works', () => {
  const free = pricing.quote({ nightlyPricePaise: 0, nights: 1, commissionPct: 10, hostGstRegistered: false, settings: settings() });
  assert.equal(free.guestTotalPaise, 0);
  assert.equal(free.hostPayoutPaise, 0);
  const noCommission = pricing.quote({ ...base, commissionPct: 0, hostGstRegistered: false, settings: settings() });
  assert.equal(noCommission.hostPayoutPaise, 399600); // only TDS
});

test('bad input is refused rather than priced', () => {
  assert.throws(() => pricing.quote({ ...base, nightlyPricePaise: 1999.5, hostGstRegistered: false, settings: settings() }));
  assert.throws(() => pricing.quote({ ...base, nights: 0, hostGstRegistered: false, settings: settings() }));
});

/* ------------------------------ after a refund ---------------------------- */

const booked = (registered) => pricing.quote({ ...base, hostGstRegistered: registered, settings: settings() });

test('full refund: the host gets nothing and nothing is deducted', () => {
  const s = pricing.settleAfterRefund(booked(false), 400000, 20000);
  assert.equal(s.keptSubtotalPaise, 0);
  assert.equal(s.commissionPaise, 0);
  assert.equal(s.tdsPaise, 0);
  assert.equal(s.hostPayoutPaise, 0);
});

test('no refund: the host gets exactly what the booking promised', () => {
  for (const registered of [false, true]) {
    const q = booked(registered);
    assert.equal(pricing.settleAfterRefund(q, 0, 0).hostPayoutPaise, q.hostPayoutPaise);
  }
});

test('50% refund: commission and taxes are recomputed on the half the host keeps', () => {
  const s = pricing.settleAfterRefund(booked(true), 200000, 10000);
  assert.equal(s.keptSubtotalPaise, 200000);
  assert.equal(s.keptStayGstPaise, 10000);
  assert.equal(s.commissionPaise, 20000);
  assert.equal(s.commissionGstPaise, 3600);
  assert.equal(s.tdsPaise, 200);
  assert.equal(s.tcsPaise, 1000);
  assert.equal(s.hostPayoutPaise, 200000 + 10000 - 20000 - 3600 - 200 - 1000);
});

test('settlement uses the rates stored on the booking, not today\'s settings', () => {
  const q = booked(false);                            // made at 10% commission, 18% GST on it
  const s = pricing.settleAfterRefund({ ...q }, 0, 0);
  assert.equal(s.commissionPaise, 40000);
  assert.equal(s.commissionGstPaise, 7200);
});
