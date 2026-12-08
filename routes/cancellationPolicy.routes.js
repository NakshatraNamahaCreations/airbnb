import express from 'express';

import asyncHandler from '../middlewares/asyncHandler.js';
import settingsService from '../services/settings.service.js';
import refundPolicy from '../services/refundPolicy.service.js';

const router = express.Router();

/**
 * GET /cancellation-policies — the three policies hosts choose from, with
 * the rules a booking made now gets, and the check-in time (India) the
 * deadlines count back from. Public: shown before signing in too.
 */
router.get('/', asyncHandler(async (req, res) => {
  const { checkInTimeIst, policies } = refundPolicy.currentPolicies(await settingsService.get());
  res.status(200).json({
    data: {
      checkInTimeIst,
      policies: refundPolicy.POLICY_IDS.map((id) => ({ id, rules: policies[id] })),
    },
  });
}));

export default router;
