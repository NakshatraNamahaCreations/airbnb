/**
 * The money of one booking, computed in one place.
 *
 * All amounts are integer paise; every percentage is rounded to the nearest
 * paisa once, on its own base. Pure functions: no database, no clock.
 *
 * Model (host-only fee, like Airbnb today):
 *   guest pays    room subtotal + GST on the stay
 *   platform      takes its commission (+ GST on it) out of the host's share,
 *                 and deducts income tax (TDS) and, for GST-registered hosts,
 *                 GST collected at source (TCS)
 *
 * Who owes the GST on the stay:
 *   host not GST-registered  the platform (CGST Act s.9(5)) — it keeps the GST
 *   host GST-registered      the host — the GST is passed on to them
 *
 * While tax is switched off in settings, no GST, TDS or TCS is applied
 * anywhere; only the commission is.
 */

const pct = (amountPaise, ratePct) => Math.round((amountPaise * ratePct) / 100);

/** GST rate for a stay, from the nightly room price (per unit per night). */
const stayGstRatePct = (nightlyPricePaise, settings) => {
  if (!settings.tax.enabled) return 0;
  const slabs = settings.tax.stayGstSlabs || [];
  for (const slab of slabs) {
    if (slab.uptoNightlyPaise === null || slab.uptoNightlyPaise === undefined
      || nightlyPricePaise <= slab.uptoNightlyPaise) {
      return slab.ratePct;
    }
  }
  return slabs.length ? slabs[slabs.length - 1].ratePct : 0;
};

/**
 * Commission % for a listing: the listing's own override, else the host's,
 * else the platform default.
 */
const resolveCommissionPct = ({ listing, host, settings }) => {
  const candidates = [listing?.commissionPct, host?.hostProfile?.commissionPct];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
  }
  return settings.commission.defaultPct;
};

/** The host's share after commission and tax deductions, for a kept room amount. */
const hostShare = ({ keptSubtotalPaise, keptStayGstPaise, gstLiability, commissionPct, settings }) => {
  const taxOn = !!settings.tax.enabled;
  const commissionPaise = pct(keptSubtotalPaise, commissionPct);
  const commissionGstPaise = taxOn ? pct(commissionPaise, settings.tax.commissionGstPct) : 0;
  const tdsPaise = taxOn ? pct(keptSubtotalPaise, settings.tax.tdsPct) : 0;
  const tcsPaise = taxOn && gstLiability === 'host' ? pct(keptSubtotalPaise, settings.tax.tcsPct) : 0;
  const stayGstToHostPaise = gstLiability === 'host' ? keptStayGstPaise : 0;

  const hostPayoutPaise = keptSubtotalPaise + stayGstToHostPaise
    - commissionPaise - commissionGstPaise - tdsPaise - tcsPaise;

  return {
    commissionPaise,
    commissionGstPaise,
    tdsPaise,
    tcsPaise,
    stayGstToHostPaise,
    hostPayoutPaise: Math.max(0, hostPayoutPaise),
  };
};

/**
 * Full breakdown for a new booking.
 *
 * @param {object} p
 * @param {number} p.nightlyPricePaise
 * @param {number} p.nights
 * @param {number} p.commissionPct
 * @param {boolean} p.hostGstRegistered  host has a GSTIN on their tax profile
 * @param {object} p.settings             platform settings
 */
const quote = ({ nightlyPricePaise, nights, commissionPct, hostGstRegistered, settings }) => {
  if (!Number.isInteger(nightlyPricePaise) || nightlyPricePaise < 0) throw new Error('nightlyPricePaise must be a whole number of paise');
  if (!Number.isInteger(nights) || nights < 1) throw new Error('nights must be at least 1');

  const taxOn = !!settings.tax.enabled;
  const subtotalPaise = nightlyPricePaise * nights;
  const ratePct = stayGstRatePct(nightlyPricePaise, settings);
  const stayGstPaise = pct(subtotalPaise, ratePct);
  const gstLiability = !taxOn ? 'none' : (hostGstRegistered ? 'host' : 'platform');

  const share = hostShare({
    keptSubtotalPaise: subtotalPaise,
    keptStayGstPaise: stayGstPaise,
    gstLiability,
    commissionPct,
    settings,
  });

  const guestTotalPaise = subtotalPaise + stayGstPaise;

  return {
    nights,
    nightlyPricePaise,
    subtotalPaise,
    stayGstRatePct: ratePct,
    stayGstPaise,
    guestTotalPaise,
    gstLiability,
    commissionPct,
    commissionGstPct: taxOn ? settings.tax.commissionGstPct : 0,
    tdsPct: taxOn ? settings.tax.tdsPct : 0,
    tcsPct: taxOn && gstLiability === 'host' ? settings.tax.tcsPct : 0,
    ...share,
    // What the platform keeps once the host is paid: commission + GST on it,
    // plus taxes it holds to pay to the government (stay GST when liable, TDS, TCS).
    platformRetainsPaise: guestTotalPaise - share.hostPayoutPaise,
  };
};

/**
 * The host's share after a cancellation, given what the guest got back.
 * Commission and tax deductions are recomputed on the room amount the host
 * keeps; rates are the ones stored on the booking, not today's settings.
 *
 * @param {object} pricing          the breakdown stored on the booking
 * @param {number} subtotalRefundPaise  room amount refunded to the guest
 * @param {number} stayGstRefundPaise   GST on the stay refunded to the guest
 */
const settleAfterRefund = (pricing, subtotalRefundPaise, stayGstRefundPaise) => {
  const keptSubtotalPaise = Math.max(0, pricing.subtotalPaise - subtotalRefundPaise);
  const keptStayGstPaise = Math.max(0, pricing.stayGstPaise - stayGstRefundPaise);
  const rates = {
    tax: {
      enabled: pricing.gstLiability !== 'none',
      commissionGstPct: pricing.commissionGstPct,
      tdsPct: pricing.tdsPct,
      tcsPct: pricing.tcsPct,
    },
  };
  return {
    keptSubtotalPaise,
    keptStayGstPaise,
    ...hostShare({
      keptSubtotalPaise,
      keptStayGstPaise,
      gstLiability: pricing.gstLiability,
      commissionPct: pricing.commissionPct,
      settings: rates,
    }),
  };
};

/** What a host earns per night at a given price (for the listing editor). */
const perNightPreview = ({ nightlyPricePaise, commissionPct, hostGstRegistered, settings }) =>
  quote({ nightlyPricePaise, nights: 1, commissionPct, hostGstRegistered, settings });

export default {
  stayGstRatePct,
  resolveCommissionPct,
  quote,
  settleAfterRefund,
  perNightPreview,
};
