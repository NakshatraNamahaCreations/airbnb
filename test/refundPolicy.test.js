/**
 * Tests for cancellation terms (services/refundPolicy.service.js): deadlines
 * count back from the refund check-in time in India time, each boundary
 * belongs to the more generous rule, nothing is refunded after check-in, and
 * older bookings keep the built-in rules from midnight UTC.
 *
 * Run:  npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import refundPolicy from '../services/refundPolicy.service.js';

const HOUR = 60 * 60 * 1000;
const checkInDate = new Date('2030-01-10T00:00:00Z'); // stored as UTC midnight of the day
const moderate = { policy: 'moderate', checkInTimeIst: '12:00', rules: refundPolicy.builtInRules('moderate') };
const refundAt = (terms, at) => refundPolicy.computeRefund({ terms, checkInDate, cancelledAt: at, subtotalPaise: 100000, taxPaise: 5000 });

test('check-in counts from the refund check-in time, India time; older bookings from midnight UTC', () => {
  assert.equal(refundPolicy.checkInAt(checkInDate, '12:00').toISOString(), '2030-01-10T06:30:00.000Z');
  assert.equal(refundPolicy.checkInAt(checkInDate, '00:00').toISOString(), '2030-01-09T18:30:00.000Z');
  assert.equal(refundPolicy.checkInAt(checkInDate, null).toISOString(), '2030-01-10T00:00:00.000Z');
});

test('each deadline belongs to the more generous rule, to the millisecond', () => {
  const start = refundPolicy.checkInAt(checkInDate, '12:00').getTime();
  const five = start - 120 * HOUR;
  const one = start - 24 * HOUR;
  assert.equal(refundAt(moderate, new Date(five)).refundPct, 100);
  assert.equal(refundAt(moderate, new Date(five + 1)).refundPct, 50);
  assert.equal(refundAt(moderate, new Date(one)).refundPct, 50);
  assert.equal(refundAt(moderate, new Date(one + 1)).refundPct, 0);
  const full = refundAt(moderate, new Date(five));
  assert.deepEqual([full.subtotalRefundPaise, full.taxRefundPaise, full.totalRefundPaise], [100000, 5000, 105000]);
  const half = refundAt(moderate, new Date(one));
  assert.deepEqual([half.subtotalRefundPaise, half.taxRefundPaise], [50000, 2500]);
});

test('nothing is refunded once check-in has passed, even with a rule at 0 hours', () => {
  const generous = { policy: 'flexible', checkInTimeIst: '12:00', rules: [{ hoursBefore: 0, refundPct: 100 }] };
  const start = refundPolicy.checkInAt(checkInDate, '12:00').getTime();
  assert.equal(refundAt(generous, new Date(start)).refundPct, 100);
  assert.equal(refundAt(generous, new Date(start + 1)).refundPct, 0);
  assert.equal(refundAt(generous, new Date(start + 48 * HOUR)).totalRefundPaise, 0);
});

test('deadlines for a stay: most generous first, same refunds merged, no-refund rules left out', () => {
  const terms = { policy: 'strict', checkInTimeIst: '14:30', rules: [
    { hoursBefore: 24, refundPct: 50 }, { hoursBefore: 336, refundPct: 100 }, { hoursBefore: 168, refundPct: 50 }, { hoursBefore: 0, refundPct: 0 },
  ] };
  const { checkInAt, deadlines } = refundPolicy.deadlines(terms, checkInDate);
  assert.equal(checkInAt.toISOString(), '2030-01-10T09:00:00.000Z');
  assert.deepEqual(deadlines.map((d) => [d.until.toISOString(), d.refundPct]), [
    ['2029-12-27T09:00:00.000Z', 100],
    ['2030-01-09T09:00:00.000Z', 50], // 7 days and 24 hours before: one 50% window, until the later one
  ]);
});

test('a booking without its own terms uses the built-in rules from midnight UTC; one with terms uses those', () => {
  const old = { cancellationPolicy: 'flexible', checkInDate };
  const t = refundPolicy.termsOfBooking(old);
  assert.deepEqual(t, { policy: 'flexible', checkInTimeIst: null, rules: [{ hoursBefore: 24, refundPct: 100 }, { hoursBefore: 0, refundPct: 0 }] });
  // 23 hours before 00:00 UTC is 25 hours before 12:00 IST: the old booking gets nothing, a new one everything.
  const at = new Date(checkInDate.getTime() - 23 * HOUR);
  assert.equal(refundPolicy.computeRefund({ terms: t, checkInDate, cancelledAt: at, subtotalPaise: 100 }).refundPct, 0);
  const now = refundPolicy.termsOfBooking({ cancellationTerms: { policy: 'flexible', checkInTimeIst: '12:00', rules: t.rules }, checkInDate });
  assert.equal(refundPolicy.computeRefund({ terms: now, checkInDate, cancelledAt: at, subtotalPaise: 100 }).refundPct, 100);
});

test('settings saved before cancellation rules existed fall back to the built-in rules and 12:00', () => {
  const c = refundPolicy.currentPolicies({});
  assert.equal(c.checkInTimeIst, '12:00');
  assert.deepEqual(c.policies.strict, [{ hoursBefore: 168, refundPct: 50 }, { hoursBefore: 0, refundPct: 0 }]);
  const mixed = refundPolicy.currentPolicies({ cancellation: { checkInTimeIst: '11:00', policies: { flexible: [{ hoursBefore: 48, refundPct: 100 }] } } });
  assert.deepEqual([mixed.checkInTimeIst, mixed.policies.flexible, mixed.policies.moderate.length], ['11:00', [{ hoursBefore: 48, refundPct: 100 }], 3]);
  assert.deepEqual(refundPolicy.termsFor('nonsense', {}).policy, 'moderate');
});

test('rules an admin sends are checked: count, whole numbers, ranges, no duplicate deadline, no refund rising nearer check-in', () => {
  const bad = [
    [[], /between 1 and 6/],
    [Array.from({ length: 7 }, (_, i) => ({ hoursBefore: i, refundPct: 0 })), /between 1 and 6/],
    [[{ hoursBefore: 1.5, refundPct: 50 }], /whole number/],
    [[{ hoursBefore: -1, refundPct: 50 }], /whole number/],
    [[{ hoursBefore: 24, refundPct: 101 }], /percentage/],
    [[{ hoursBefore: 24, refundPct: 50 }, { hoursBefore: 24, refundPct: 0 }], /same deadline/],
    [[{ hoursBefore: 120, refundPct: 50 }, { hoursBefore: 24, refundPct: 100 }], /can't go up/],
  ];
  for (const [rules, message] of bad) assert.throws(() => refundPolicy.validateRules(rules, 'Moderate policy'), message);
  assert.deepEqual(
    refundPolicy.validateRules([{ hoursBefore: 0, refundPct: 0 }, { hoursBefore: 72, refundPct: 100 }], 'Flexible policy'),
    [{ hoursBefore: 72, refundPct: 100 }, { hoursBefore: 0, refundPct: 0 }],
  );
});
