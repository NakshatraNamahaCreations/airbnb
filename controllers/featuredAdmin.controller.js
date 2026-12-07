/**
 * Admin featured areas: the rows on the app's home screen. Each area is a
 * centre and a radius; the app shows the nearest live listings inside it
 * (controllers/featured.controller.js, getFeatured). The admin view shows
 * exactly those listings, how many more are there but hidden from guests, and
 * overlaps between areas.
 */
import mongoose from 'mongoose';

import FeaturedArea from '../models/featured.model.js';
import Listing from '../models/listing.model.js';
import listingVisibility from '../services/listingVisibility.service.js';
import { writeAudit } from '../utils/auditLogger.js';
import { presignPut, publicUrlFor } from '../config/s3Client.js';

/**
 * Where uploaded area images go: the admin folder listing photos already use,
 * which the bucket serves publicly (the app shows those photos today).
 */
const IMAGE_PREFIX = 'listings/admin/';
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

const isOid = (id) => mongoose.Types.ObjectId.isValid(id) && /^[0-9a-f]{24}$/i.test(String(id));
const EARTH_KM = 6378.1;
/** The app shows up to this many listings per area. */
const APP_LIMIT = 10;
const ORDER = { order: 1, createdAt: 1, _id: 1 };

const distanceKm = ([lng1, lat1], [lng2, lat2]) => {
  const rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
};

/** What the app would show for a centre and radius, plus counts. */
const coverage = async ([lng, lat], radiusKm, visible) => {
  const within = { location: { $geoWithin: { $centerSphere: [[lng, lat], radiusKm / EARTH_KM] } } };
  const [live, total, shown, cities] = await Promise.all([
    Listing.countDocuments({ ...visible.filter, ...within }),
    Listing.countDocuments(within),
    // The same query the app's feed runs: nearest live listings first.
    Listing.aggregate([
      { $geoNear: { near: { type: 'Point', coordinates: [lng, lat] }, distanceField: 'distance', maxDistance: radiusKm * 1000, spherical: true, query: visible.filter } },
      { $limit: APP_LIMIT },
      { $project: { title: 1, city: 1, pricePerNight: 1, distance: 1, image: { $arrayElemAt: ['$imageUrls', 0] } } },
    ]),
    Listing.aggregate([
      { $match: within },
      { $group: { _id: { $toLower: { $trim: { input: { $ifNull: ['$city', ''] } } } }, n: { $sum: 1 }, name: { $first: '$city' } } },
      { $match: { _id: { $ne: '' } } },
      { $sort: { n: -1 } },
      { $limit: 1 },
    ]),
  ]);
  return {
    liveListings: live,
    hiddenListings: Math.max(0, total - live),
    city: cities[0]?.name || null,
    appListings: shown.map((l) => ({
      _id: l._id,
      title: l.title || null,
      city: l.city || null,
      image: l.image || null,
      pricePerNight: l.pricePerNight ?? null,
      distanceKm: Math.round((l.distance / 1000) * 10) / 10,
    })),
  };
};

/** Validates a create or edit body. Returns { set } or { error }. */
const parseBody = (body = {}, partial = false) => {
  const set = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 60) return { error: 'Name must be 2 to 60 characters' };
    set.name = name;
  }
  if (!partial || body.lat !== undefined || body.lng !== undefined) {
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) return { error: 'Latitude must be between -90 and 90' };
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) return { error: 'Longitude must be between -180 and 180' };
    if (lat === 0 && lng === 0) return { error: 'Pick a location: 0, 0 is in the ocean' };
    set.location = { type: 'Point', coordinates: [lng, lat] };
  }
  if (!partial || body.radiusKm !== undefined) {
    const r = Number(body.radiusKm);
    if (!Number.isFinite(r) || r < 0.5 || r > 50) return { error: 'Radius must be between 0.5 and 50 km' };
    set.radiusKm = Math.round(r * 10) / 10;
  }
  if (body.active !== undefined) set.active = body.active === true || body.active === 'true';
  if (body.imageUrl !== undefined) {
    // Only an image uploaded through this console (or none).
    const url = body.imageUrl === null ? '' : String(body.imageUrl).trim();
    if (url && !(url.startsWith(publicUrlFor(IMAGE_PREFIX)) && url.includes('featured_'))) return { error: 'Upload the image here: links from other sites aren’t accepted' };
    set.imageUrl = url || null;
  }
  return { set };
};

const shape = (a, cov, overlaps) => ({
  _id: a._id,
  name: a.name,
  lat: a.location?.coordinates?.[1] ?? null,
  lng: a.location?.coordinates?.[0] ?? null,
  radiusKm: a.radiusKm ?? 3,
  imageUrl: a.imageUrl || null,
  active: a.active !== false,
  order: a.order ?? 0,
  createdAt: a.createdAt || null,
  updatedAt: a.updatedAt || null,
  ...cov,
  // Shown in the app: switched on and with at least one live listing.
  inApp: a.active !== false && cov.liveListings > 0,
  overlaps,
});

/** GET /admin/featured-areas — in app order, with what each shows. */
const listFeaturedAdmin = async (req, res) => {
  try {
    const [areas, visible] = await Promise.all([FeaturedArea.find().sort(ORDER).lean(), listingVisibility.rules()]);
    const covs = await Promise.all(areas.map((a) => coverage(a.location.coordinates, a.radiusKm ?? 3, visible)));
    let position = 0;
    const data = areas.map((a, i) => {
      const overlaps = areas
        .filter((b) => String(b._id) !== String(a._id))
        .map((b) => ({ _id: b._id, name: b.name, distanceKm: distanceKm(a.location.coordinates, b.location.coordinates), limit: (a.radiusKm ?? 3) + (b.radiusKm ?? 3) }))
        .filter((b) => b.distanceKm < b.limit)
        .map((b) => ({ _id: b._id, name: b.name, distanceKm: Math.round(b.distanceKm * 10) / 10 }));
      const row = shape(a, covs[i], overlaps);
      return { ...row, appPosition: row.inApp ? ++position : null };
    });
    return res.status(200).json({ data });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/featured-areas/preview?lat&lng&radiusKm — what a centre and radius would show, before saving. */
const previewFeaturedArea = async (req, res) => {
  try {
    const { set, error } = parseBody({ name: 'preview', ...req.query });
    if (error) return res.status(422).json({ message: error });
    const visible = await listingVisibility.rules();
    return res.status(200).json({ data: await coverage(set.location.coordinates, set.radiusKm, visible) });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** POST /admin/featured-areas { name, lat, lng, radiusKm, active } — added at the end of the app's list. */
const createFeaturedAdmin = async (req, res) => {
  try {
    const { set, error } = parseBody(req.body);
    if (error) return res.status(422).json({ message: error });
    const last = await FeaturedArea.findOne().sort({ order: -1 }).select('order').lean();
    const area = await FeaturedArea.create({ ...set, order: (last?.order ?? 0) + 1 });
    await writeAudit(req, { action: 'featured.create', target: { model: 'FeaturedArea', id: area._id }, payload: set });
    return res.status(201).json({ message: 'featured area created', data: area });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** PATCH /admin/featured-areas/:id { name?, lat?, lng?, radiusKm?, active? } */
const updateFeaturedAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const { set, error } = parseBody(req.body, true);
    if (error) return res.status(422).json({ message: error });
    if (Object.keys(set).length === 0) return res.status(422).json({ message: 'nothing to change' });
    const before = await FeaturedArea.findById(id).lean();
    if (!before) return res.status(404).json({ message: 'featured area not found' });
    const area = await FeaturedArea.findByIdAndUpdate(id, { $set: set }, { new: true });
    await writeAudit(req, {
      action: 'featured.update',
      target: { model: 'FeaturedArea', id },
      payload: { set, before: { name: before.name, location: before.location, radiusKm: before.radiusKm, active: before.active !== false } },
    });
    return res.status(200).json({ message: 'featured area updated', data: area });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** DELETE /admin/featured-areas/:id */
const deleteFeaturedAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const area = await FeaturedArea.findByIdAndDelete(id).lean();
    if (!area) return res.status(404).json({ message: 'featured area not found' });
    await writeAudit(req, {
      action: 'featured.delete',
      target: { model: 'FeaturedArea', id },
      payload: { name: area.name, location: area.location, radiusKm: area.radiusKm },
    });
    return res.status(200).json({ message: 'featured area deleted' });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** POST /admin/featured-areas/image { contentType } — a presigned upload for an area's cover image. */
const presignFeaturedImage = async (req, res) => {
  try {
    const contentType = req.body?.contentType || 'image/jpeg';
    const ext = IMAGE_TYPES[contentType];
    if (!ext) return res.status(422).json({ message: 'Use a JPG, PNG or WebP image' });
    const key = `${IMAGE_PREFIX}${req.adminId}/featured_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const upload = await presignPut({ key, contentType });
    return res.status(200).json({ data: { url: upload.url, publicUrl: upload.publicUrl } });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** PUT /admin/featured-areas/order { ids: [...] } — the full list, in the new app order. */
const reorderFeaturedAdmin = async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : null;
    if (!ids || !ids.every(isOid) || new Set(ids).size !== ids.length) return res.status(422).json({ message: 'ids must be a list of featured area ids' });
    const existing = (await FeaturedArea.find().select('_id').lean()).map((a) => String(a._id));
    if (existing.length !== ids.length || !existing.every((id) => ids.includes(id))) {
      return res.status(409).json({ message: 'The list changed since you loaded it. Reload and try again.' });
    }
    await FeaturedArea.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: id }, update: { $set: { order: i + 1 } } } })));
    await writeAudit(req, { action: 'featured.reorder', target: { model: 'FeaturedArea' }, payload: { ids } });
    return res.status(200).json({ message: 'order saved' });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export {
  listFeaturedAdmin,
  previewFeaturedArea,
  createFeaturedAdmin,
  updateFeaturedAdmin,
  deleteFeaturedAdmin,
  reorderFeaturedAdmin,
  presignFeaturedImage,
};
