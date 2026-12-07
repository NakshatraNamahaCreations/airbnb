/**
 * Tests for the printable invoice pages.
 *
 * Run:  npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { default: docs } = await import('../services/invoiceDocument.service.js');
const { default: pricing } = await import('../services/pricing.service.js');

const business = {
  legalName: 'Stay Finder Pvt Ltd', address: '1 Residency Road, Bengaluru', gstin: '29AAACS1234C1Z5',
  stateCode: '29', sacStay: '996311', sacCommission: '998599', sacHostPlan: '998599',
};
const settings = {
  commission: { defaultPct: 10 },
  tax: { enabled: true, commissionGstPct: 18, tdsPct: 0.1, tcsPct: 0.5,
    stayGstSlabs: [{ uptoNightlyPaise: 750000, ratePct: 5 }, { uptoNightlyPaise: null, ratePct: 18 }] },
};
const p = pricing.quote({ nightlyPricePaise: 200000, nights: 2, commissionPct: 10, hostGstRegistered: false, settings });
const booking = {
  _id: 'b1', checkInDate: new Date('2026-12-20T00:00:00Z'), checkOutDate: new Date('2026-12-22T00:00:00Z'),
  confirmedAt: new Date('2026-12-05T06:00:00Z'), pricing: p,
  taxSnapshot: { propertyStateCode: '29', hostStateCode: '33' },
  invoices: { stay: 'STY2627-000001', commission: 'COM2627-000001', creditNotes: [] },
};
const host = { name: 'Asha', hostProfile: { tax: { nameOnPan: 'Asha Rao', gstStatus: 'unregistered',
  billingAddress: { line1: '4 Beach Road', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' } } } };

test('same-state supply splits GST into CGST and SGST; another state is IGST', () => {
  assert.deepEqual(docs.taxLines(20000, 5, '29', '29').map((t) => t.label), ['CGST @ 2.5%', 'SGST @ 2.5%']);
  assert.deepEqual(docs.taxLines(7200, 18, '33', '29'), [{ label: 'IGST @ 18%', paise: 7200 }]);
});

test('stay invoice: the rule-46 essentials are on the page', () => {
  const html = docs.stayInvoice({ booking, listing: { title: 'Garden room', city: 'Bengaluru' }, guest: { name: 'Ravi' }, business });
  for (const must of ['Tax Invoice', 'STY2627-000001', '05-12-2026', 'Stay Finder Pvt Ltd', '29AAACS1234C1Z5',
    'Ravi', 'Karnataka (29)', '996311', '₹4,000.00', 'CGST @ 2.5%', 'SGST @ 2.5%', '₹4,200.00',
    'reverse charge: No', 'section 9(5)', 'Garden room', '2 nights']) {
    assert.ok(html.includes(must), `missing: ${must}`);
  }
});

test('commission invoice to a host in another state uses IGST and the host\'s address', () => {
  const html = docs.commissionInvoice({ booking, listing: { title: 'Garden room', city: 'Bengaluru' }, host, business });
  for (const must of ['COM2627-000001', 'Asha Rao', 'Chennai', 'Tamil Nadu (33)', 'IGST @ 18%', '₹400.00', '₹72.00', '₹472.00', 'Unregistered']) {
    assert.ok(html.includes(must), `missing: ${must}`);
  }
  assert.ok(!html.includes('CGST'));
});

test('credit note names the invoice it reduces', () => {
  const note = { number: 'CRN2627-000001', for: 'stay', taxablePaise: 200000, gstPaise: 10000, issuedAt: new Date('2026-12-08T06:00:00Z') };
  const html = docs.creditNote({ booking, listing: null, guest: { name: 'Ravi' }, host, business, note });
  for (const must of ['Credit Note', 'CRN2627-000001', 'Against invoice STY2627-000001', '₹2,100.00', 'Total credit']) {
    assert.ok(html.includes(must), `missing: ${must}`);
  }
});

test('host plan invoice', () => {
  const sub = { invoiceNumber: 'SUB2627-000001', lastPaymentAt: new Date('2026-12-05T06:00:00Z'), planName: 'Host plan',
    durationCount: 1, durationUnit: 'year', billingStateCode: '33', basePaise: 9900, gstRatePct: 18, gstPaise: 1782 };
  const html = docs.hostPlanInvoice({ subscription: sub, host, business });
  for (const must of ['SUB2627-000001', 'Host plan: 1 year of hosting access', '₹99.00', 'IGST @ 18%', '₹17.82', '₹116.82']) {
    assert.ok(html.includes(must), `missing: ${must}`);
  }
});

test('text from users cannot inject markup into the page', () => {
  const html = docs.stayInvoice({ booking, listing: { title: '<script>alert(1)</script>', city: 'X' }, guest: { name: '"><img src=x onerror=1>' }, business });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;'));
});
