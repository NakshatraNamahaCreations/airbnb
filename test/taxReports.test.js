/**
 * Tests for the monthly tax reports.
 *
 * Run:  npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { default: reports } = await import('../services/taxReports.service.js');
const { default: pricing } = await import('../services/pricing.service.js');

const settings = {
  commission: { defaultPct: 10 },
  tax: {
    enabled: true, commissionGstPct: 18, tdsPct: 0.1, tcsPct: 0.5,
    stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: null, ratePct: 18 }],
  },
};
const business = { stateCode: '29' }; // platform registered in Karnataka
const december = reports.monthRange('2026-12');
const inDecember = new Date('2026-12-10T06:00:00Z');

const booking = ({ registered = false, propertyState = '29', hostState = '29', creditNotes = [], settlement } = {}) => {
  const p = pricing.quote({ nightlyPricePaise: 200000, nights: 2, commissionPct: 10, hostGstRegistered: registered, settings });
  return {
    _id: 'b1',
    hostId: 'h1',
    confirmedAt: inDecember,
    pricing: settlement ? { ...p, settlement } : p,
    taxSnapshot: { propertyStateCode: propertyState, hostStateCode: hostState, hostGstin: registered ? '29ABCPE1234F1Z5' : undefined },
    invoices: { stay: registered ? undefined : 'STY2627-000001', commission: 'COM2627-000001', creditNotes },
  };
};

const col = (name) => reports.GST_HEADER.indexOf(name);

test('months run on India time', () => {
  const r = reports.monthRange('2026-12');
  assert.equal(r.from.toISOString(), '2026-11-30T18:30:00.000Z');
  assert.equal(r.to.toISOString(), '2026-12-31T18:30:00.000Z');
  assert.equal(reports.monthRange('2026-13'), null);
  assert.equal(reports.monthRange('Dec'), null);
});

test('same state: CGST and SGST halves; other state: IGST', () => {
  assert.deepEqual(reports.split(20001, '29', '29'), { cgst: 10000, sgst: 10001, igst: 0 });
  assert.deepEqual(reports.split(20000, '33', '29'), { cgst: 0, sgst: 0, igst: 20000 });
});

test('GST report: a stay invoice and a commission invoice for an unregistered host', () => {
  const { rows } = reports.gstRows({ bookings: [booking()], subscriptions: [], business, range: december });
  assert.equal(rows.length, 2);
  const stay = rows.find((r) => r[0] === 'stay_invoice');
  assert.equal(stay[col('taxable_value_inr')], '4000.00');
  assert.equal(stay[col('total_gst_inr')], '200.00');
  assert.equal(stay[col('cgst_inr')], '100.00');
  const commission = rows.find((r) => r[0] === 'commission_invoice');
  assert.equal(commission[col('taxable_value_inr')], '400.00');
  assert.equal(commission[col('total_gst_inr')], '72.00');
});

test('GST report: a property in another state is IGST', () => {
  const { rows } = reports.gstRows({ bookings: [booking({ propertyState: '33' })], subscriptions: [], business, range: december });
  const stay = rows.find((r) => r[0] === 'stay_invoice');
  assert.equal(stay[col('igst_inr')], '200.00');
  assert.equal(stay[col('cgst_inr')], '0.00');
});

test('GST report: no stay invoice when the host owes the stay GST', () => {
  const { rows } = reports.gstRows({ bookings: [booking({ registered: true })], subscriptions: [], business, range: december });
  assert.deepEqual(rows.map((r) => r[0]), ['commission_invoice']);
  assert.equal(rows[0][col('counterparty_gstin')], '29ABCPE1234F1Z5');
});

test('GST report: a 50% refund gives negative credit-note rows for the stay and the commission', () => {
  const b = booking({
    creditNotes: [
      { number: 'CRN2627-000001', for: 'stay', refundPaise: 210000, taxablePaise: 200000, gstPaise: 10000, issuedAt: inDecember },
      { number: 'CRN2627-000002', for: 'commission', taxablePaise: 20000, gstPaise: 3600, issuedAt: inDecember },
    ],
  });
  const { rows } = reports.gstRows({ bookings: [b], subscriptions: [], business, range: december });
  const stayNote = rows.find((r) => r[0] === 'credit_note_stay');
  assert.equal(stayNote[col('taxable_value_inr')], '-2000.00');
  assert.equal(stayNote[col('total_gst_inr')], '-100.00');
  const commissionNote = rows.find((r) => r[0] === 'credit_note_commission');
  assert.notEqual(commissionNote[col('document_number')], stayNote[col('document_number')]);
  assert.equal(commissionNote[col('taxable_value_inr')], '-200.00');
  assert.equal(commissionNote[col('total_gst_inr')], '-36.00');
});

test('GST report: host plan invoices, and nothing from another month', () => {
  const sub = { _id: 's1', invoiceNumber: 'SUB2627-000001', lastPaymentAt: inDecember, billingStateCode: '29', basePaise: 9900, gstRatePct: 18, gstPaise: 1782 };
  const old = { ...sub, _id: 's0', invoiceNumber: 'SUB2627-000000', lastPaymentAt: new Date('2026-11-15T00:00:00Z') };
  const { rows } = reports.gstRows({ bookings: [], subscriptions: [sub, old], business, range: december });
  assert.equal(rows.length, 1);
  assert.equal(rows[0][col('taxable_value_inr')], '99.00');
  assert.equal(rows[0][col('total_gst_inr')], '17.82');
});

test('TCS report: only registered hosts, on what they finally kept', () => {
  const full = booking({ registered: true });
  const halved = { ...booking({ registered: true }), _id: 'b2', pricing: { ...full.pricing, settlement: pricing.settleAfterRefund(full.pricing, 200000, 10000) } };
  const { rows } = reports.tcsRows({ bookings: [full, halved, booking()], range: december });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], ['29ABCPE1234F1Z5', '29', 2, '6000.00', 0.5, '30.00']);
});

test('TDS report: per host, with the PAN supplied', () => {
  const hosts = new Map([['h1', { pan: 'ABCPE1234F', nameOnPan: 'Asha Rao', entityType: 'individual' }]]);
  const { rows } = reports.tdsRows({ bookings: [booking(), { ...booking(), _id: 'b2' }], hosts, range: december });
  assert.deepEqual(rows[0], ['h1', 'Asha Rao', 'ABCPE1234F', 'individual', 2, '8000.00', 0.1, '8.00']);
});

test('CSV: quoted, negatives kept as numbers, formulas neutralised', () => {
  const csv = reports.toCsv({ header: ['a', 'b', 'c'], rows: [['-2000.00', '=HYPERLINK("x")', 'say "hi"']] });
  assert.equal(csv, '"a","b","c"\r\n"-2000.00","\'=HYPERLINK(""x"")","say ""hi"""\r\n');
});
