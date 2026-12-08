/**
 * The one definition of "a guest may see and book this listing".
 *
 * Every guest-facing listing query adds these conditions, so drafts, listings
 * awaiting review, paused or rejected listings, listings of suspended, deleted
 * or missing hosts, and (when the host plan is switched on) listings of hosts
 * without an active plan never reach guests.
 */
import settingsService from './settings.service.js';

/** Listing statuses a guest may see and book. */
const PUBLIC_STATUSES = ['active', 'approved'];

/**
 * The current rules, read once per request:
 *   filter    Mongo conditions selecting only listings guests may see
 *   isPublic  the same rule for a listing document already loaded
 */
const rules = async () => {
  const settings = await settingsService.get();
  const planRequired = !!settings.hostPlan.required;
  const now = new Date();

  // `hostInactive: null` also matches listings that never had the field.
  const filter = { status: { $in: PUBLIC_STATUSES }, hostInactive: null };
  if (planRequired) filter.hostSubActiveUntil = { $gt: now };

  const isPublic = (listing) =>
    !!listing &&
    PUBLIC_STATUSES.includes(listing.status) &&
    !listing.hostInactive &&
    (!planRequired || (!!listing.hostSubActiveUntil && new Date(listing.hostSubActiveUntil) > now));

  return { filter, isPublic, planRequired };
};

export default { PUBLIC_STATUSES, rules };
