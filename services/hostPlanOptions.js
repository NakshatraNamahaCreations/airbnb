/**
 * The host plans on offer, read from platform settings.
 *
 * Plans differ only by price and length: every plan gives the same hosting
 * access, and every purchase is stored as a `host_plan` subscription row with
 * the chosen plan's id, name, price and length copied onto it.
 *
 * Settings saved before plans became a list hold a single plan in
 * `hostPlan.name / pricePaise / durationCount / durationUnit`. Until an admin
 * saves the list, that plan is read from those fields under a fixed id, so
 * nothing has to be migrated and the first save keeps the same id.
 */

/** Id of the plan derived from the old single-plan fields. */
const LEGACY_OPTION_ID = 'standard';

/** Most plans the admin can define. */
const MAX_PLANS = 8;

const fromLegacy = (hostPlan = {}) => ({
  id: LEGACY_OPTION_ID,
  name: hostPlan.name || 'Host plan',
  description: '',
  pricePaise: hostPlan.pricePaise ?? 9900,
  durationCount: hostPlan.durationCount ?? 1,
  durationUnit: hostPlan.durationUnit || 'year',
  onSale: true,
  recommended: false,
});

const clean = (p) => ({
  id: String(p.id),
  name: p.name,
  description: p.description || '',
  pricePaise: p.pricePaise,
  durationCount: p.durationCount,
  durationUnit: p.durationUnit,
  onSale: p.onSale !== false,
  recommended: !!p.recommended,
});

/** Every plan the admin has defined, in display order (on sale or not). */
const planOptions = (settings) => {
  const list = settings?.hostPlan?.plans;
  if (Array.isArray(list) && list.length > 0) return list.map(clean);
  return [fromLegacy(settings?.hostPlan)];
};

/** The plans hosts can buy now, in display order. */
const onSaleOptions = (settings) => planOptions(settings).filter((p) => p.onSale);

/**
 * The plan picked when the caller names none (older app versions): the
 * recommended plan if it is on sale, otherwise the first plan on sale.
 */
const defaultOption = (settings) => {
  const onSale = onSaleOptions(settings);
  return onSale.find((p) => p.recommended) || onSale[0] || null;
};

/** A plan on sale by id, or null. */
const findOnSale = (settings, id) => onSaleOptions(settings).find((p) => p.id === String(id)) || null;

/** Length of a plan in months (for comparing plans by monthly price). */
const monthsOf = (p) => (p.durationUnit === 'year' ? p.durationCount * 12 : p.durationCount);

export default { LEGACY_OPTION_ID, MAX_PLANS, planOptions, onSaleOptions, defaultOption, findOnSale, monthsOf };
