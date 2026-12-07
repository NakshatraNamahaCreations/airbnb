/**
 * Monthly tax reports for the accountant, as rows ready for CSV.
 *
 *   gst  one row per tax document in the month: host plan invoices, stay
 *        invoices (where the platform owes the GST), commission invoices, and
 *        credit notes for refunds. CGST+SGST when the place of supply is the
 *        platform's own state, otherwise IGST.
 *   tcs  GST collected at source from GST-registered hosts, per host GSTIN
 *        (for the monthly TCS return).
 *   tds  income tax deducted from each host's earnings (for the quarterly
 *        TDS return), per host.
 *
 * Months are calendar months in India time. Amounts in rupees with 2 decimals.
 * These reports total what the system recorded; the accountant decides how
 * they are filed.
 */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** UTC start and end of a calendar month in India time. month = 'YYYY-MM'. */
const monthRange = (month) => {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  return {
    from: new Date(Date.UTC(y, mo, 1) - IST_OFFSET_MS),
    to: new Date(Date.UTC(y, mo + 1, 1) - IST_OFFSET_MS),
  };
};

const rupees = (paise) => (Math.round(paise || 0) / 100).toFixed(2);
const inRange = (date, range) => !!date && date >= range.from && date < range.to;
const istDate = (d) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Split a GST amount into CGST/SGST (same state) or IGST (different state). */
const split = (gstPaise, placeStateCode, businessStateCode) => {
  if (placeStateCode && businessStateCode && placeStateCode === businessStateCode) {
    const cgst = Math.floor(gstPaise / 2);
    return { cgst, sgst: gstPaise - cgst, igst: 0 };
  }
  return { cgst: 0, sgst: 0, igst: gstPaise };
};

const GST_HEADER = [
  'document_type', 'document_number', 'document_date', 'place_of_supply_state_code', 'counterparty_gstin',
  'taxable_value_inr', 'gst_rate_pct', 'cgst_inr', 'sgst_inr', 'igst_inr', 'total_gst_inr', 'reference',
];

/**
 * @param {object[]} bookings       bookings with pricing, taxSnapshot, invoices
 * @param {object[]} subscriptions  paid host plan rows
 * @param {object}   business       settings.business
 * @param {{from: Date, to: Date}} range
 */
const gstRows = ({ bookings, subscriptions, business, range }) => {
  const rows = [];
  const push = (type, number, date, place, gstin, taxable, rate, gst, ref) => {
    const s = split(gst, place, business.stateCode);
    rows.push([type, number, istDate(date), place || '', gstin || '', rupees(taxable), rate,
      rupees(s.cgst), rupees(s.sgst), rupees(s.igst), rupees(gst), ref]);
  };

  for (const sub of subscriptions) {
    const ref = `subscription:${sub._id}`;
    if (sub.invoiceNumber && inRange(sub.lastPaymentAt, range)) {
      push('host_plan_invoice', sub.invoiceNumber, sub.lastPaymentAt, sub.billingStateCode, '',
        sub.basePaise, sub.gstRatePct, sub.gstPaise, ref);
    }
    for (const note of (sub.creditNotes || []).filter((n) => inRange(n.issuedAt, range))) {
      push('credit_note_host_plan', note.number, note.issuedAt, sub.billingStateCode, '',
        -(note.taxablePaise || 0), sub.gstRatePct, -(note.gstPaise || 0), ref);
    }
  }

  for (const b of bookings) {
    const p = b.pricing || {};
    const snap = b.taxSnapshot || {};
    const inv = b.invoices || {};
    const ref = `booking:${b._id}`;

    if (inv.stay && inRange(b.confirmedAt, range)) {
      push('stay_invoice', inv.stay, b.confirmedAt, snap.propertyStateCode, '',
        p.subtotalPaise, p.stayGstRatePct, p.stayGstPaise, ref);
    }
    if (inv.commission && inRange(b.confirmedAt, range)) {
      push('commission_invoice', inv.commission, b.confirmedAt, snap.hostStateCode, snap.hostGstin,
        p.commissionPaise, p.commissionGstPct, p.commissionGstPaise, ref);
    }

    // Credit notes, each against the invoice it reduces.
    for (const note of (inv.creditNotes || []).filter((n) => inRange(n.issuedAt, range))) {
      if (note.for === 'stay') {
        push('credit_note_stay', note.number, note.issuedAt, snap.propertyStateCode, '',
          -(note.taxablePaise || 0), p.stayGstRatePct, -(note.gstPaise || 0), ref);
      } else if (note.for === 'commission') {
        push('credit_note_commission', note.number, note.issuedAt, snap.hostStateCode, snap.hostGstin,
          -(note.taxablePaise || 0), p.commissionGstPct, -(note.gstPaise || 0), ref);
      }
    }
  }
  return { header: GST_HEADER, rows };
};

/** Final amounts for a booking: after any cancellation or refund. */
const finalShare = (b) => {
  const p = b.pricing || {};
  const s = p.settlement;
  return {
    taxable: s ? s.keptSubtotalPaise : p.subtotalPaise,
    tcs: s ? s.tcsPaise : p.tcsPaise,
    tds: s ? s.tdsPaise : p.tdsPaise,
  };
};

const TCS_HEADER = ['host_gstin', 'host_state_code', 'bookings', 'net_taxable_value_inr', 'tcs_rate_pct', 'tcs_inr'];

/** TCS per registered host, for bookings confirmed in the month. */
const tcsRows = ({ bookings, range }) => {
  const byGstin = new Map();
  for (const b of bookings) {
    if (!inRange(b.confirmedAt, range)) continue;
    const gstin = b.taxSnapshot?.hostGstin;
    const { taxable, tcs } = finalShare(b);
    if (!gstin || !(b.pricing?.tcsPct > 0)) continue;
    const row = byGstin.get(gstin) || { state: b.taxSnapshot?.propertyStateCode || gstin.slice(0, 2), count: 0, taxable: 0, tcs: 0, rate: b.pricing.tcsPct };
    row.count += 1;
    row.taxable += taxable || 0;
    row.tcs += tcs || 0;
    byGstin.set(gstin, row);
  }
  return {
    header: TCS_HEADER,
    rows: [...byGstin.entries()].map(([gstin, r]) => [gstin, r.state, r.count, rupees(r.taxable), r.rate, rupees(r.tcs)]),
  };
};

const TDS_HEADER = ['host_id', 'name_on_pan', 'pan', 'entity_type', 'bookings', 'gross_amount_inr', 'tds_rate_pct', 'tds_inr'];

/**
 * TDS per host, for bookings confirmed in the month.
 * @param {Map<string, {pan: string, nameOnPan: string, entityType: string}>} hosts  by host id
 */
const tdsRows = ({ bookings, hosts, range }) => {
  const byHost = new Map();
  for (const b of bookings) {
    if (!inRange(b.confirmedAt, range) || !b.hostId) continue;
    const { taxable, tds } = finalShare(b);
    if (!(b.pricing?.tdsPct > 0)) continue;
    const key = String(b.hostId);
    const row = byHost.get(key) || { count: 0, gross: 0, tds: 0, rate: b.pricing.tdsPct };
    row.count += 1;
    row.gross += taxable || 0;
    row.tds += tds || 0;
    byHost.set(key, row);
  }
  return {
    header: TDS_HEADER,
    rows: [...byHost.entries()].map(([id, r]) => {
      const h = hosts.get(id) || {};
      return [id, h.nameOnPan || '', h.pan || '', h.entityType || '', r.count, rupees(r.gross), r.rate, rupees(r.tds)];
    }),
  };
};

const csvCell = (v) => {
  const s = String(v ?? '');
  const safe = /^[=+@\t\r]/.test(s) || (/^-/.test(s) && !/^-\d/.test(s)) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

const toCsv = ({ header, rows }) =>
  `${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

export default { monthRange, split, gstRows, tcsRows, tdsRows, toCsv, GST_HEADER, TCS_HEADER, TDS_HEADER };
