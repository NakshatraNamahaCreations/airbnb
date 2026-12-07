/**
 * Admin suggested destinations: the photo cards on the app's home screen.
 * Tapping one searches live stays within 3 km of its point (the app sends no
 * radius, so the search's default applies), so each row says how many stays
 * a guest would find.
 */
import mongoose from 'mongoose';

import Suggestion from '../models/suggestion.model.js';
import Listing from '../models/listing.model.js';
import listingVisibility from '../services/listingVisibility.service.js';
import { writeAudit } from '../utils/auditLogger.js';
import { presignPut } from '../config/s3Client.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id) && /^[0-9a-f]{24}$/i.test(String(id));
const EARTH_KM = 6378.1;
/** What a tap searches (controllers/listing.controller.js searchListings default). */
const TAP_RADIUS_KM = 3;
/** A wider look, to tell "move the point" from "no stays in this city yet". */
const WIDE_RADIUS_KM = 25;
/** App order: numbered ones after older un-numbered ones, which stay newest first. */
const APP_ORDER = { order: 1, createdAt: -1, _id: -1 };
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_BULK = 200;

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

const coverage = async ([lng, lat], visible) => {
  const within = (km) => ({ location: { $geoWithin: { $centerSphere: [[lng, lat], km / EARTH_KM] } } });
  const [tap, wide, sample] = await Promise.all([
    Listing.countDocuments({ ...visible.filter, ...within(TAP_RADIUS_KM) }),
    Listing.countDocuments({ ...visible.filter, ...within(WIDE_RADIUS_KM) }),
    Listing.aggregate([
      { $geoNear: { near: { type: 'Point', coordinates: [lng, lat] }, distanceField: 'distance', maxDistance: TAP_RADIUS_KM * 1000, spherical: true, query: visible.filter } },
      { $limit: 4 },
      { $project: { title: 1, distance: 1, image: { $arrayElemAt: ['$imageUrls', 0] } } },
    ]),
  ]);
  return {
    staysOnTap: tap,
    staysWithin25Km: wide,
    nearby: sample.map((l) => ({ _id: l._id, title: l.title || null, image: l.image || null, distanceKm: Math.round((l.distance / 1000) * 10) / 10 })),
  };
};

/**
 * Validates one destination. Accepts { place, lat, lng } or the older
 * { place, location: { coordinates: [lng, lat] } }. Returns { set } or { error }.
 */
const parseOne = (input = {}, partial = false) => {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { error: 'Each row must be an object like { "place": …, "lat": …, "lng": … }' };
  const body = input;
  const set = {};
  if (!partial || body.place !== undefined) {
    const place = String(body.place ?? '').trim().replace(/\s+/g, ' ');
    if (place.length < 2 || place.length > 40) return { error: 'Place must be 2 to 40 characters' };
    set.place = place;
  }
  const coords = Array.isArray(body.location?.coordinates) ? body.location.coordinates : null;
  const hasPoint = body.lat !== undefined || body.lng !== undefined || coords;
  if (!partial || hasPoint) {
    const lat = Number(coords ? coords[1] : body.lat);
    const lng = Number(coords ? coords[0] : body.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) return { error: 'Latitude must be between -90 and 90' };
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) return { error: 'Longitude must be between -180 and 180' };
    if (lat === 0 && lng === 0) return { error: 'Pick a location: 0, 0 is in the ocean' };
    set.location = { type: 'Point', coordinates: [lng, lat] };
  }
  if (body.imageUrl !== undefined) {
    const url = body.imageUrl === null ? '' : String(body.imageUrl).trim();
    if (url && !/^https:\/\/\S+$/i.test(url)) return { error: 'The image must be an https link (or upload one)' };
    set.imageUrl = url || null;
  }
  if (body.isActive !== undefined) set.isActive = body.isActive === true || body.isActive === 'true';
  return { set };
};

const shape = (s, cov, extra = {}) => ({
  _id: s._id,
  place: s.place,
  lat: s.location?.coordinates?.[1] ?? null,
  lng: s.location?.coordinates?.[0] ?? null,
  imageUrl: s.imageUrl || null,
  isActive: s.isActive !== false,
  createdAt: s.createdAt || null,
  updatedAt: s.updatedAt || null,
  ...cov,
  ...extra,
});

/** GET /admin/suggested-destinations — in app order, with what a tap finds and anything to fix. */
const listSuggestionsAdmin = async (req, res) => {
  try {
    const [rows, visible] = await Promise.all([Suggestion.find().sort(APP_ORDER).lean(), listingVisibility.rules()]);
    const covs = await Promise.all(rows.map((s) => (s.location?.coordinates?.length === 2 ? coverage(s.location.coordinates, visible) : { staysOnTap: 0, staysWithin25Km: 0, nearby: [] })));
    const names = new Map();
    for (const s of rows) names.set(norm(s.place), (names.get(norm(s.place)) || 0) + 1);
    let position = 0;
    const data = rows.map((s, i) => {
      const issues = [];
      if (!s.imageUrl) issues.push('no_image');
      if (!s.location?.coordinates || s.location.coordinates.length !== 2) issues.push('no_location');
      else if (covs[i].staysOnTap === 0) issues.push(covs[i].staysWithin25Km > 0 ? 'no_stays_near_point' : 'no_stays_in_area');
      if ((names.get(norm(s.place)) || 0) > 1) issues.push('duplicate');
      // Letters, spaces and . ' - only: catches test leftovers like "Bangalore**123".
      if (!/^[\p{L}\p{M}\s.'-]+$/u.test(s.place || '')) issues.push('odd_name');
      const active = s.isActive !== false;
      return shape(s, covs[i], { appPosition: active ? ++position : null, issues });
    });
    return res.status(200).json({ data, tapRadiusKm: TAP_RADIUS_KM });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/suggested-destinations/preview?lat&lng — what a tap there would find. */
const previewSuggestion = async (req, res) => {
  try {
    const { set, error } = parseOne({ place: 'preview', lat: req.query.lat, lng: req.query.lng });
    if (error) return res.status(422).json({ message: error });
    const visible = await listingVisibility.rules();
    return res.status(200).json({ data: { ...(await coverage(set.location.coordinates, visible)), tapRadiusKm: TAP_RADIUS_KM } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

const nextOrder = async () => ((await Suggestion.findOne({ order: { $ne: null } }).sort({ order: -1 }).select('order').lean())?.order ?? 0) + 1;

/** POST /admin/suggested-destinations { place, lat, lng, imageUrl?, isActive? } — added at the end. */
const createSuggestionAdmin = async (req, res) => {
  try {
    const { set, error } = parseOne(req.body);
    if (error) return res.status(422).json({ message: error });
    const doc = await Suggestion.create({ ...set, order: await nextOrder() });
    await writeAudit(req, { action: 'suggestion.create', target: { model: 'Suggestion', id: doc._id }, payload: set });
    return res.status(201).json({ message: 'destination created', data: doc });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** PATCH /admin/suggested-destinations/:id */
const updateSuggestionAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { set, error } = parseOne(req.body, true);
    if (error) return res.status(422).json({ message: error });
    if (Object.keys(set).length === 0) return res.status(422).json({ message: 'nothing to change' });
    const before = await Suggestion.findById(id).lean();
    if (!before) return res.status(404).json({ message: 'destination not found' });
    const doc = await Suggestion.findByIdAndUpdate(id, { $set: set }, { new: true });
    await writeAudit(req, {
      action: 'suggestion.update',
      target: { model: 'Suggestion', id },
      payload: { set, before: { place: before.place, location: before.location, imageUrl: before.imageUrl || null, isActive: before.isActive !== false } },
    });
    return res.status(200).json({ message: 'destination updated', data: doc });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** DELETE /admin/suggested-destinations/:id */
const deleteSuggestionAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const doc = await Suggestion.findByIdAndDelete(id).lean();
    if (!doc) return res.status(404).json({ message: 'destination not found' });
    await writeAudit(req, { action: 'suggestion.delete', target: { model: 'Suggestion', id }, payload: { place: doc.place, location: doc.location, imageUrl: doc.imageUrl || null } });
    return res.status(200).json({ message: 'destination deleted' });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** PUT /admin/suggested-destinations/order { ids } — the full list, in the new app order. */
const reorderSuggestionsAdmin = async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
    if (!ids || !ids.every(isOid) || new Set(ids).size !== ids.length) return res.status(422).json({ message: 'ids must be a list of destination ids' });
    const existing = (await Suggestion.find().select('_id').lean()).map((s) => String(s._id));
    if (existing.length !== ids.length || !existing.every((id) => ids.includes(id))) {
      return res.status(409).json({ message: 'The list changed since you loaded it. Reload and try again.' });
    }
    await Suggestion.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { order: i + 1 } } } })));
    await writeAudit(req, { action: 'suggestion.reorder', target: { model: 'Suggestion' }, payload: { ids } });
    return res.status(200).json({ message: 'order saved' });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/**
 * POST /admin/suggested-destinations/bulk?dryRun=1  [ { place, lat, lng | location, imageUrl?, isActive? } ]
 * Checks every row first. A dry run only reports; otherwise the valid rows are
 * added (rows whose place already exists, or repeats within the file, are skipped).
 */
const bulkSuggestionsAdmin = async (req, res) => {
  try {
    if (!Array.isArray(req.body)) return res.status(422).json({ message: 'Send a JSON list of destinations' });
    if (req.body.length === 0) return res.status(422).json({ message: 'The list is empty' });
    if (req.body.length > MAX_BULK) return res.status(422).json({ message: `At most ${MAX_BULK} at a time` });
    const existing = new Set((await Suggestion.find().select('place').lean()).map((s) => norm(s.place)));
    const seen = new Set();
    const rows = req.body.map((item, i) => {
      const { set, error } = parseOne(item);
      if (error) return { row: i + 1, place: item?.place ?? null, status: 'invalid', reason: error };
      const key = norm(set.place);
      if (existing.has(key)) return { row: i + 1, place: set.place, status: 'duplicate', reason: 'Already in the list' };
      if (seen.has(key)) return { row: i + 1, place: set.place, status: 'duplicate', reason: 'Repeated in this file' };
      seen.add(key);
      return { row: i + 1, place: set.place, status: 'ok', set };
    });
    const ok = rows.filter((r) => r.status === 'ok');
    const report = rows.map(({ set, ...r }) => r);
    if (req.query.dryRun === '1' || req.query.dryRun === 'true') {
      return res.status(200).json({ data: { dryRun: true, toAdd: ok.length, rows: report } });
    }
    let order = await nextOrder();
    const docs = ok.length ? await Suggestion.insertMany(ok.map((r) => ({ ...r.set, order: order++ }))) : [];
    await writeAudit(req, { action: 'suggestion.bulk', target: { model: 'Suggestion' }, payload: { added: docs.length, skipped: rows.length - docs.length } });
    return res.status(201).json({ data: { dryRun: false, added: docs.length, rows: report } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** POST /admin/suggested-destinations/image { contentType } — a presigned upload for a destination photo. */
const presignSuggestionImage = async (req, res) => {
  try {
    const contentType = req.body?.contentType || 'image/jpeg';
    const ext = IMAGE_TYPES[contentType];
    if (!ext) return res.status(422).json({ message: 'Use a JPG, PNG or WebP image' });
    // The admin folder listing photos already use, which the bucket serves publicly.
    const key = `listings/admin/${req.adminId}/destination_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const upload = await presignPut({ key, contentType });
    return res.status(200).json({ data: { url: upload.url, publicUrl: upload.publicUrl } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export {
  listSuggestionsAdmin,
  previewSuggestion,
  createSuggestionAdmin,
  updateSuggestionAdmin,
  deleteSuggestionAdmin,
  reorderSuggestionsAdmin,
  bulkSuggestionsAdmin,
  presignSuggestionImage,
};
