/**
 * GET /admin/reports/:type?month=YYYY-MM — monthly tax reports as CSV.
 * type is gst, tcs or tds ('.csv' on the end is allowed). super_admin only; every download is audited. The TDS report contains full
 * PANs, which is why it is restricted.
 */
import Booking from '../models/booking.model.js';
import Subscription from '../models/subscription.model.js';
import User from '../models/user.model.js';
import settingsService from '../services/settings.service.js';
import taxReports from '../services/taxReports.service.js';
import fieldCrypto from '../utils/fieldCrypto.js';
import { writeAuditOrFail } from '../utils/auditLogger.js';
import { serverError } from '../utils/serverError.js';

const TYPES = ['gst', 'tcs', 'tds'];

const downloadReport = async (req, res) => {
  try {
    const type = String(req.params.type || '').replace(/\.csv$/, '');
    if (!TYPES.includes(type)) return res.status(404).json({ message: 'unknown report' });
    const range = taxReports.monthRange(req.query.month);
    if (!range) return res.status(422).json({ message: 'month must be YYYY-MM' });

    const settings = await settingsService.get();

    // Bookings confirmed in the month, plus any with a credit note in it.
    const bookings = await Booking.find({
      pricing: { $exists: true },
      $or: [
        { confirmedAt: { $gte: range.from, $lt: range.to } },
        { 'invoices.creditNotes.issuedAt': { $gte: range.from, $lt: range.to } },
      ],
    }).select('hostId confirmedAt pricing taxSnapshot invoices').lean();

    let report;
    if (type === 'gst') {
      const subscriptions = await Subscription.find({
        invoiceNumber: { $exists: true },
        $or: [
          { lastPaymentAt: { $gte: range.from, $lt: range.to } },
          { 'creditNotes.issuedAt': { $gte: range.from, $lt: range.to } },
        ],
      }).select('invoiceNumber lastPaymentAt billingStateCode basePaise gstRatePct gstPaise creditNotes').lean();
      report = taxReports.gstRows({ bookings, subscriptions, business: settings.business, range });
    } else if (type === 'tcs') {
      report = taxReports.tcsRows({ bookings, range });
    } else {
      const ids = [...new Set(bookings.map((b) => String(b.hostId)).filter(Boolean))];
      const users = await User.find({ _id: { $in: ids } })
        .select('+hostProfile.tax.panEnc hostProfile.tax.nameOnPan hostProfile.tax.entityType')
        .lean();
      const hosts = new Map(users.map((u) => [String(u._id), {
        pan: u.hostProfile?.tax?.panEnc ? fieldCrypto.decrypt(u.hostProfile.tax.panEnc) : '',
        nameOnPan: u.hostProfile?.tax?.nameOnPan || '',
        entityType: u.hostProfile?.tax?.entityType || '',
      }]));
      report = taxReports.tdsRows({ bookings, hosts, range });
    }

    await writeAuditOrFail(req, {
      action: 'report.download',
      target: { model: 'Report' },
      payload: { type, month: req.query.month, rows: report.rows.length },
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${type}-${req.query.month}.csv"`);
    return res.status(200).send(taxReports.toCsv(report));
  } catch (err) {
    return serverError(req, res, err);
  }
};

export { downloadReport };
