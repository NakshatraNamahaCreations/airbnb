/**
 * What guests may see of a listing. Internal fields (the private property
 * proof, the registration number, the commission rate, which admin created
 * it, plan bookkeeping) are for the host and admins only.
 *
 * The host's own screens use /listings/me, which keeps everything.
 */
const PRIVATE_FIELDS = [
  'propertyProofKey',
  'registrationNumber',
  'commissionPct',
  'createdByAdminId',
  'hostSubActiveUntil',
  'hostInactive',
  'hostInactiveReason',
  '__v',
];

/** A copy of a (lean) listing without the private fields. Leaves null/undefined alone. */
export const publicListing = (listing) => {
  if (!listing || typeof listing !== 'object') return listing;
  const out = { ...listing };
  for (const f of PRIVATE_FIELDS) delete out[f];
  return out;
};

/** For aggregation pipelines: `{ $project: hidePrivateFields }`. */
export const hidePrivateFields = Object.fromEntries(PRIVATE_FIELDS.map((f) => [f, 0]));

/** Largest search/nearby radius accepted, in metres, and most results returned. */
export const MAX_RADIUS_M = 100 * 1000;
export const MAX_GEO_RESULTS = 200;

/** A radius from the request, clamped to 1 m – MAX_RADIUS_M; `fallback` when missing or bad. */
export const clampRadius = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, MAX_RADIUS_M);
};
