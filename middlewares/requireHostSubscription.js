import settingsService from '../services/settings.service.js';
import hostTaxProfile from '../services/hostTaxProfile.service.js';

/**
 * When the host plan is switched on in platform settings, a host needs
 * complete tax & payout details and an active plan to add or edit listings.
 * Must run after `authenticate` (it reads `req.user`).
 */
const requireHostSubscription = async (req, res, next) => {
  try {
    const settings = await settingsService.get();
    if (!settings.hostPlan.required) return next();

    const missing = hostTaxProfile.missing(req.user?.hostProfile);
    if (missing.length > 0) {
      return res.status(403).json({
        code: 'tax_profile_required',
        message: 'Add your tax and payout details before listing a property.',
        missing,
      });
    }

    const until = req.user?.hostProfile?.subscriptionActiveUntil;
    if (until && new Date(until) > new Date()) return next();

    return res.status(403).json({
      code: 'subscription_required',
      message: 'An active host plan is required to list a property.',
    });
  } catch (err) {
    return next(err);
  }
};

export default requireHostSubscription;
