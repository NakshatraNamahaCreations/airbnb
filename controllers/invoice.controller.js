/**
 * Printable invoices and credit notes.
 *
 * A browser can't send the app's login header when it opens a link, so:
 *   1. the signed-in user (or an admin) asks for a link:
 *        GET /invoices/link?kind=host_plan|stay|commission|credit_note&id=<id>[&number=<CRN…>]
 *      which checks the document is theirs and returns a URL valid 15 minutes;
 *   2. that URL (GET /invoices/view?t=…) returns the HTML page.
 */
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';

import Booking from '../models/booking.model.js';
import Listing from '../models/listing.model.js';
import Subscription from '../models/subscription.model.js';
import User from '../models/user.model.js';
import settingsService from '../services/settings.service.js';
import docs from '../services/invoiceDocument.service.js';

const KINDS = ['host_plan', 'stay', 'commission', 'credit_note'];
const LINK_MINUTES = 15;
const AUDIENCE = 'invoice-view';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

/**
 * Find the document and check the viewer may see it.
 * viewer: { userId } for app users, { admin: true } for admins.
 * Returns { kind, record, note } or throws { status, message }.
 */
const locate = async ({ kind, id, number }, viewer) => {
  const deny = (status, message) => { throw Object.assign(new Error(message), { status }); };
  if (!KINDS.includes(kind)) deny(422, 'kind must be host_plan, stay, commission or credit_note');
  if (!isOid(id)) deny(400, 'invalid id');

  if (kind === 'host_plan') {
    const sub = await Subscription.findById(id).lean();
    if (!sub?.invoiceNumber) deny(404, 'no invoice for this payment');
    if (!viewer.admin && String(sub.userId) !== String(viewer.userId)) deny(404, 'no invoice for this payment');
    return { kind, record: sub };
  }

  // A credit note can also belong to a host plan payment.
  if (kind === 'credit_note') {
    const sub = await Subscription.findById(id).lean();
    if (sub) {
      const subNote = (sub.creditNotes || []).find((n) => n.number === number);
      if (!subNote) deny(404, 'credit note not found');
      if (!viewer.admin && String(sub.userId) !== String(viewer.userId)) deny(404, 'credit note not found');
      return { kind: 'host_plan_credit_note', record: sub, note: subNote };
    }
  }

  const booking = await Booking.findById(id).lean();
  if (!booking) deny(404, 'booking not found');
  const isGuest = String(booking.guestId) === String(viewer.userId);
  const isHost = String(booking.hostId) === String(viewer.userId);

  if (kind === 'stay') {
    if (!booking.invoices?.stay) deny(404, 'no stay invoice for this booking');
    if (!viewer.admin && !isGuest) deny(404, 'no stay invoice for this booking');
    return { kind, record: booking };
  }
  if (kind === 'commission') {
    if (!booking.invoices?.commission) deny(404, 'no commission invoice for this booking');
    if (!viewer.admin && !isHost) deny(404, 'no commission invoice for this booking');
    return { kind, record: booking };
  }
  const note = (booking.invoices?.creditNotes || []).find((n) => n.number === number);
  if (!note) deny(404, 'credit note not found');
  const allowed = viewer.admin || (note.for === 'stay' ? isGuest : isHost);
  if (!allowed) deny(404, 'credit note not found');
  return { kind, record: booking, note };
};

const renderDocument = async ({ kind, record, note }) => {
  const settings = await settingsService.get();
  const business = settings.business;
  if (kind === 'host_plan' || kind === 'host_plan_credit_note') {
    const host = await User.findById(record.userId).select('name hostProfile.tax').lean();
    return kind === 'host_plan'
      ? docs.hostPlanInvoice({ subscription: record, host, business })
      : docs.hostPlanCreditNote({ subscription: record, host, business, note });
  }
  const [listing, guest, host] = await Promise.all([
    Listing.findById(record.listingId).select('title city').lean(),
    User.findById(record.guestId).select('name').lean(),
    User.findById(record.hostId).select('name hostProfile.tax').lean(),
  ]);
  if (kind === 'stay') return docs.stayInvoice({ booking: record, listing, guest, business });
  if (kind === 'commission') return docs.commissionInvoice({ booking: record, listing, host, business });
  return docs.creditNote({ booking: record, listing, guest, host, business, note });
};

const linkFor = (req, query) => {
  const t = jwt.sign({ ...query }, process.env.JWT_SECRET, { expiresIn: `${LINK_MINUTES}m`, audience: AUDIENCE });
  // Behind nginx the request arrives as http; use the original scheme.
  const proto = (req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  return {
    url: `${proto}://${req.get('host')}/api/v1/invoices/view?t=${encodeURIComponent(t)}`,
    expiresInSeconds: LINK_MINUTES * 60,
  };
};

const readQuery = (q) => ({ kind: String(q.kind || ''), id: String(q.id || ''), number: q.number ? String(q.number) : undefined });

/** GET /invoices/link — for the signed-in app user. */
const userLink = async (req, res) => {
  try {
    const query = readQuery(req.query);
    await locate(query, { userId: req.userId });
    return res.status(200).json({ data: linkFor(req, query) });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.status ? err.message : 'internal_error' });
  }
};

/** GET /admin/invoices/link — admins can open any document. */
const adminLink = async (req, res) => {
  try {
    const query = readQuery(req.query);
    await locate(query, { admin: true });
    return res.status(200).json({ data: linkFor(req, query) });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.status ? err.message : 'internal_error' });
  }
};

/** GET /invoices/view?t=… — the page itself. No login: the short-lived link is the permission. */
const view = async (req, res) => {
  let query;
  try {
    query = jwt.verify(String(req.query.t || ''), process.env.JWT_SECRET, { audience: AUDIENCE });
  } catch {
    return res.status(401).type('text/plain').send('This link has expired. Open the invoice from the app again.');
  }
  try {
    const found = await locate(readQuery(query), { admin: true }); // ownership was checked when the link was made
    const html = await renderDocument(found);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:");
    return res.status(200).type('html').send(html);
  } catch (err) {
    return res.status(err.status || 500).type('text/plain').send(err.status ? err.message : 'Something went wrong');
  }
};

export { userLink, adminLink, view };
