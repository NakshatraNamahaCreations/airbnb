/**
 * Printable tax invoices and credit notes as self-contained HTML pages
 * (print or "save as PDF" from any browser or phone).
 *
 * Contents follow GST invoice rule 46: supplier name, address and GSTIN;
 * number and date; recipient name, address and GSTIN (if registered); place
 * of supply with state name; SAC; description; taxable value; rate and
 * amount of CGST/SGST or IGST; reverse charge; signature.
 *
 * Pure functions: callers load the records and pass them in.
 * Wording and SAC codes need the company accountant's confirmation.
 */
import taxIds from '../utils/taxIds.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const inr = (paise) => {
  const n = (paise || 0) / 100;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const istDate = (d) => {
  const x = new Date(new Date(d).getTime() + IST_OFFSET_MS);
  return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${x.getUTCFullYear()}`;
};
const stateLabel = (code) => (code ? `${taxIds.STATE_BY_GST_CODE[code] || 'Unknown'} (${code})` : '—');

/** CGST+SGST when supplier and place of supply are in the same state, else IGST. */
const taxLines = (gstPaise, ratePct, placeCode, supplierCode) => {
  if (placeCode && placeCode === supplierCode) {
    const cgst = Math.floor(gstPaise / 2);
    return [
      { label: `CGST @ ${ratePct / 2}%`, paise: cgst },
      { label: `SGST @ ${ratePct / 2}%`, paise: gstPaise - cgst },
    ];
  }
  return [{ label: `IGST @ ${ratePct}%`, paise: gstPaise }];
};

/**
 * One document.
 * @param {object} d
 * @param {'invoice'|'credit_note'} d.type
 * @param {string} d.number
 * @param {Date}   d.date
 * @param {object} d.business       settings.business
 * @param {{name: string, address?: string, gstin?: string}} d.recipient
 * @param {string} d.placeOfSupplyCode
 * @param {{description: string, sac: string, taxablePaise: number}} d.line
 * @param {number} d.gstRatePct
 * @param {number} d.gstPaise
 * @param {string} [d.note]          extra statement printed under the table
 * @param {string} [d.againstNumber] for a credit note: the invoice it reduces
 */
const render = (d) => {
  const title = d.type === 'credit_note' ? 'Credit Note' : 'Tax Invoice';
  const taxes = taxLines(d.gstPaise, d.gstRatePct, d.placeOfSupplyCode, d.business.stateCode);
  const total = d.line.taxablePaise + d.gstPaise;
  const rows = taxes.map((t) => `<tr><td colspan="3" class="r">${esc(t.label)}</td><td class="r">${inr(t.paise)}</td></tr>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} ${esc(d.number)}</title>
<style>
  :root { color-scheme: light; }
  body { font: 14px/1.45 -apple-system, "Segoe UI", Roboto, "Noto Sans", Arial, sans-serif; color: #111; background: #fff; margin: 0; }
  .page { max-width: 760px; margin: 0 auto; padding: 24px 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .muted { color: #555; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin: 20px 0; }
  .box { border: 1px solid #ccc; border-radius: 6px; padding: 12px; }
  .box h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #555; margin: 0 0 6px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border-bottom: 1px solid #ddd; padding: 8px 6px; text-align: left; vertical-align: top; }
  th { font-size: 12px; color: #555; }
  .r { text-align: right; }
  .total td { font-weight: 700; border-top: 2px solid #111; }
  .foot { margin-top: 24px; font-size: 12px; color: #444; }
  .print { margin: 16px 0; padding: 8px 14px; border: 1px solid #111; background: #fff; border-radius: 6px; cursor: pointer; font: inherit; }
  @media (max-width: 560px) { .grid { grid-template-columns: 1fr; } }
  @media print { .print { display: none; } .page { padding: 0; } }
</style>
</head>
<body>
<main class="page">
  <h1>${esc(title)}</h1>
  <div class="muted">No. <strong>${esc(d.number)}</strong> · Date ${esc(istDate(d.date))}</div>
  ${d.againstNumber ? `<div class="muted">Against invoice ${esc(d.againstNumber)}</div>` : ''}
  <button class="print" onclick="window.print()">Print / Save as PDF</button>

  <div class="grid">
    <section class="box">
      <h2>Supplier</h2>
      <div><strong>${esc(d.business.legalName)}</strong></div>
      <div>${esc(d.business.address)}</div>
      <div>GSTIN: ${esc(d.business.gstin)}</div>
      <div>State: ${esc(stateLabel(d.business.stateCode))}</div>
    </section>
    <section class="box">
      <h2>Recipient</h2>
      <div><strong>${esc(d.recipient.name)}</strong></div>
      ${d.recipient.address ? `<div>${esc(d.recipient.address)}</div>` : ''}
      <div>GSTIN: ${esc(d.recipient.gstin || 'Unregistered')}</div>
      <div>Place of supply: ${esc(stateLabel(d.placeOfSupplyCode))}</div>
    </section>
  </div>

  <table>
    <thead><tr><th>Description</th><th>SAC</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead>
    <tbody>
      <tr><td>${esc(d.line.description)}</td><td>${esc(d.line.sac)}</td><td class="r">${esc(d.gstRatePct)}%</td><td class="r">${inr(d.line.taxablePaise)}</td></tr>
      <tr><td colspan="3" class="r">Taxable value</td><td class="r">${inr(d.line.taxablePaise)}</td></tr>
      ${rows}
      <tr class="total"><td colspan="3" class="r">${d.type === 'credit_note' ? 'Total credit' : 'Total'}</td><td class="r">${inr(total)}</td></tr>
    </tbody>
  </table>

  <div class="foot">
    <p>Tax payable on reverse charge: No.</p>
    ${d.note ? `<p>${esc(d.note)}</p>` : ''}
    <p>This is a computer-generated document and does not need a signature.<br>For ${esc(d.business.legalName)} — Authorised signatory</p>
  </div>
</main>
</body>
</html>`;
};

/* -------------------------------------------------------------------------- */
/* building each kind of document from stored records                         */
/* -------------------------------------------------------------------------- */

const hostRecipient = (host) => {
  const tax = host?.hostProfile?.tax || {};
  const a = tax.billingAddress || {};
  return {
    name: tax.nameOnPan || host?.name || '',
    address: [a.line1, a.city, a.state, a.pincode].filter(Boolean).join(', '),
    gstin: tax.gstStatus === 'registered' ? tax.gstin : undefined,
  };
};

const nightsText = (p) => `${p.nights} night${p.nights === 1 ? '' : 's'}`;

/** Host plan invoice. */
const hostPlanInvoice = ({ subscription, host, business }) => render({
  type: 'invoice',
  number: subscription.invoiceNumber,
  date: subscription.lastPaymentAt,
  business,
  recipient: hostRecipient(host),
  placeOfSupplyCode: subscription.billingStateCode,
  line: {
    description: `${subscription.planName || 'Host plan'}: ${subscription.durationCount} ${subscription.durationUnit}${subscription.durationCount === 1 ? '' : 's'} of hosting access`,
    sac: business.sacHostPlan,
    taxablePaise: subscription.basePaise,
  },
  gstRatePct: subscription.gstRatePct,
  gstPaise: subscription.gstPaise,
});

const stayDescription = (booking, listing) => {
  const p = booking.pricing;
  const where = listing ? `${listing.title}, ${listing.city}` : 'Accommodation';
  return `Accommodation: ${where}. ${nightsText(p)}, ${istDate(booking.checkInDate)} to ${istDate(booking.checkOutDate)}`;
};

/** Stay invoice to the guest (only where the platform owes the stay GST). */
const stayInvoice = ({ booking, listing, guest, business }) => render({
  type: 'invoice',
  number: booking.invoices.stay,
  date: booking.confirmedAt,
  business,
  recipient: { name: guest?.name || 'Guest' },
  placeOfSupplyCode: booking.taxSnapshot?.propertyStateCode,
  line: { description: stayDescription(booking, listing), sac: business.sacStay, taxablePaise: booking.pricing.subtotalPaise },
  gstRatePct: booking.pricing.stayGstRatePct,
  gstPaise: booking.pricing.stayGstPaise,
  note: 'Accommodation supplied through an electronic commerce operator; GST paid by the operator under section 9(5) of the CGST Act, 2017.',
});

/** Commission invoice to the host. */
const commissionInvoice = ({ booking, listing, host, business }) => render({
  type: 'invoice',
  number: booking.invoices.commission,
  date: booking.confirmedAt,
  business,
  recipient: { ...hostRecipient(host), gstin: booking.taxSnapshot?.hostGstin || hostRecipient(host).gstin },
  placeOfSupplyCode: booking.taxSnapshot?.hostStateCode,
  line: {
    description: `Platform commission (${booking.pricing.commissionPct}%) on booking ${booking._id}: ${stayDescription(booking, listing)}`,
    sac: business.sacCommission,
    taxablePaise: booking.pricing.commissionPaise,
  },
  gstRatePct: booking.pricing.commissionGstPct,
  gstPaise: booking.pricing.commissionGstPaise,
});

/** A credit note against the stay or commission invoice. */
const creditNote = ({ booking, listing, guest, host, business, note }) => {
  const forStay = note.for === 'stay';
  return render({
    type: 'credit_note',
    number: note.number,
    date: note.issuedAt,
    againstNumber: forStay ? booking.invoices.stay : booking.invoices.commission,
    business,
    recipient: forStay
      ? { name: guest?.name || 'Guest' }
      : { ...hostRecipient(host), gstin: booking.taxSnapshot?.hostGstin || hostRecipient(host).gstin },
    placeOfSupplyCode: forStay ? booking.taxSnapshot?.propertyStateCode : booking.taxSnapshot?.hostStateCode,
    line: {
      description: forStay
        ? `Refund: ${stayDescription(booking, listing)}`
        : `Commission no longer charged after refund on booking ${booking._id}`,
      sac: forStay ? business.sacStay : business.sacCommission,
      taxablePaise: note.taxablePaise || 0,
    },
    gstRatePct: forStay ? booking.pricing.stayGstRatePct : booking.pricing.commissionGstPct,
    gstPaise: note.gstPaise || 0,
  });
};

/** A credit note against a host plan invoice (the plan payment was refunded). */
const hostPlanCreditNote = ({ subscription, host, business, note }) => render({
  type: 'credit_note',
  number: note.number,
  date: note.issuedAt,
  againstNumber: subscription.invoiceNumber,
  business,
  recipient: hostRecipient(host),
  placeOfSupplyCode: subscription.billingStateCode,
  line: {
    description: `Refund: ${subscription.planName || 'Host plan'} payment`,
    sac: business.sacHostPlan,
    taxablePaise: note.taxablePaise || 0,
  },
  gstRatePct: subscription.gstRatePct,
  gstPaise: note.gstPaise || 0,
});

export default { render, taxLines, hostPlanInvoice, hostPlanCreditNote, stayInvoice, commissionInvoice, creditNote, esc };
