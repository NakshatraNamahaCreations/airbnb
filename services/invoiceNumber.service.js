/**
 * Tax document numbers: one gap-free sequence per series per financial year.
 *
 * GST rules: at most 16 characters, unique within a financial year, only
 * letters, digits, '-' and '/'. Format: <SERIES><YY><YY>-<6 digits>,
 * e.g. SUB2627-000001 (14 characters).
 *
 * Series:
 *   SUB  host plan sold to a host
 *   COM  commission charged to a host
 *   STY  stay sold to a guest, where the platform owes the GST (unregistered host)
 *   CRN  credit note (a refund that reduces an earlier invoice)
 */
import Counter from '../models/counter.model.js';
import hostTaxProfile from './hostTaxProfile.service.js';

const SERIES = ['SUB', 'COM', 'STY', 'CRN'];

/** Next number in a series, for the financial year containing `date`. */
const next = async (series, date = new Date()) => {
  if (!SERIES.includes(series)) throw new Error(`Unknown invoice series ${series}`);
  const fy = hostTaxProfile.financialYear(date); // e.g. "2026-27"
  const key = `${series}/${fy}`;
  const counter = await Counter.findOneAndUpdate(
    { key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true },
  );
  const yy = `${fy.slice(2, 4)}${fy.slice(5, 7)}`;
  return `${series}${yy}-${String(counter.seq).padStart(6, '0')}`;
};

export default { SERIES, next };
