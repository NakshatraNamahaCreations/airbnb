/**
 * Commission: admin overrides per host and per listing, and what a host sees.
 *
 * Which rate applies to a booking: the listing's override, else the host's,
 * else the platform default (services/pricing.service.js). A change applies
 * to bookings made after it; each booking keeps the rate it was made at.
 */
import mongoose from 'mongoose';

import User from '../models/user.model.js';
import Listing from '../models/listing.model.js';
import settingsService from '../services/settings.service.js';
import pricingService from '../services/pricing.service.js';
import { writeAudit } from '../utils/auditLogger.js';

const isOid = (id) => mongoose.Types.ObjectId.isValid(id);

/** null clears the override; otherwise a number inside the settings' limits. */
const readOverride = (body, settings) => {
  const v = body?.commissionPct;
  if (v === null) return { value: null };
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    return { error: 'commissionPct must be a number, or null to use the default' };
  }
  const { minPct, maxPct } = settings.commission;
  if (v < minPct || v > maxPct) return { error: `commissionPct must be between ${minPct}% and ${maxPct}%` };
  return { value: Math.round(v * 100) / 100 };
};

const isRegistered = (host) =>
  host?.hostProfile?.tax?.gstStatus === 'registered' && !!host?.hostProfile?.tax?.gstin;

/* -------------------------------------------------------------------------- */
/* admin                                                                      */
/* -------------------------------------------------------------------------- */

/** PATCH /admin/users/:id/commission  { commissionPct: number | null } */
const setHostCommission = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const settings = await settingsService.get();
    const { value, error } = readOverride(req.body, settings);
    if (error) return res.status(422).json({ message: error });

    const before = await User.findById(id).select('hostProfile.commissionPct').lean();
    if (!before) return res.status(404).json({ message: 'user not found' });

    await User.updateOne(
      { _id: id },
      value === null ? { $unset: { 'hostProfile.commissionPct': 1 } } : { $set: { 'hostProfile.commissionPct': value } },
    );
    await writeAudit(req, {
      action: 'commission.host',
      target: { model: 'User', id },
      payload: { from: before.hostProfile?.commissionPct ?? null, to: value, reason: String(req.body?.reason || '') },
    });
    return res.status(200).json({
      message: value === null ? 'host uses the default commission' : 'host commission updated',
      data: { commissionPct: value, defaultPct: settings.commission.defaultPct },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** PATCH /admin/listings/:id/commission  { commissionPct: number | null } */
const setListingCommission = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const settings = await settingsService.get();
    const { value, error } = readOverride(req.body, settings);
    if (error) return res.status(422).json({ message: error });

    const before = await Listing.findById(id).select('commissionPct').lean();
    if (!before) return res.status(404).json({ message: 'listing not found' });

    await Listing.updateOne(
      { _id: id },
      value === null ? { $unset: { commissionPct: 1 } } : { $set: { commissionPct: value } },
      { timestamps: false }, // not a host edit: keep the listing's review waiting time
    );
    await writeAudit(req, {
      action: 'commission.listing',
      target: { model: 'Listing', id },
      payload: { from: before.commissionPct ?? null, to: value, reason: String(req.body?.reason || '') },
    });
    return res.status(200).json({
      message: value === null ? 'listing uses the host / default commission' : 'listing commission updated',
      data: { commissionPct: value },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/** GET /admin/listings/:id/commission — which rate applies and where it comes from. */
const getListingCommission = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isOid(id)) return res.status(400).json({ message: 'invalid id' });
    const listing = await Listing.findById(id).select('commissionPct hostId pricePerNight').lean();
    if (!listing) return res.status(404).json({ message: 'listing not found' });
    const [settings, host] = await Promise.all([
      settingsService.get(),
      User.findById(listing.hostId).select('hostProfile.commissionPct hostProfile.tax.gstStatus hostProfile.tax.gstin').lean(),
    ]);
    const effectivePct = pricingService.resolveCommissionPct({ listing, host, settings });
    const source = typeof listing.commissionPct === 'number' ? 'listing'
      : typeof host?.hostProfile?.commissionPct === 'number' ? 'host' : 'default';
    return res.status(200).json({
      data: {
        effectivePct,
        source,
        listingPct: listing.commissionPct ?? null,
        hostPct: host?.hostProfile?.commissionPct ?? null,
        defaultPct: settings.commission.defaultPct,
        perNight: pricingService.perNightPreview({
          nightlyPricePaise: Math.round(Number(listing.pricePerNight || 0) * 100),
          commissionPct: effectivePct,
          hostGstRegistered: isRegistered(host),
          settings,
        }),
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

/* -------------------------------------------------------------------------- */
/* host                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * GET /listings/me/earnings-preview?pricePerNight=2000[&listingId=…]
 * What the host earns for one night at that price, after commission and tax.
 */
const hostEarningsPreview = async (req, res) => {
  try {
    const price = Number(req.query.pricePerNight);
    if (!Number.isFinite(price) || price < 0 || price > 10000000) {
      return res.status(422).json({ message: 'pricePerNight must be a number of rupees' });
    }
    let listing = null;
    if (req.query.listingId) {
      if (!isOid(req.query.listingId)) return res.status(400).json({ message: 'invalid listingId' });
      listing = await Listing.findOne({ _id: req.query.listingId, hostId: req.userId }).select('commissionPct').lean();
      if (!listing) return res.status(404).json({ message: 'listing not found' });
    }
    const [settings, host] = await Promise.all([
      settingsService.get(),
      User.findById(req.userId).select('hostProfile.commissionPct hostProfile.tax.gstStatus hostProfile.tax.gstin').lean(),
    ]);
    const commissionPct = pricingService.resolveCommissionPct({ listing, host, settings });
    const p = pricingService.perNightPreview({
      nightlyPricePaise: Math.round(price * 100),
      commissionPct,
      hostGstRegistered: isRegistered(host),
      settings,
    });
    return res.status(200).json({
      data: {
        nightlyPricePaise: p.nightlyPricePaise,
        guestPaysPaise: p.guestTotalPaise,
        stayGstPaise: p.stayGstPaise,
        stayGstRatePct: p.stayGstRatePct,
        gstLiability: p.gstLiability,
        commissionPct: p.commissionPct,
        commissionPaise: p.commissionPaise,
        commissionGstPaise: p.commissionGstPaise,
        tdsPaise: p.tdsPaise,
        tcsPaise: p.tcsPaise,
        youEarnPaise: p.hostPayoutPaise,
        taxEnabled: !!settings.tax.enabled,
      },
    });
  } catch (err) {
    return res.status(500).json({ message: 'internal_error', details: err?.message });
  }
};

export { setHostCommission, setListingCommission, getListingCommission, hostEarningsPreview };
