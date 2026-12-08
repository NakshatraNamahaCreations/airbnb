import express from 'express';
import {
  getPlan,
  createSubscriptionOrder,
  verifySubscriptionPayment,
  getMySubscription,
} from '../controllers/subscription.controller.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { orderLimiter } from '../middlewares/rateLimit.js';

const router = express.Router();

router.use(authenticate);

router.get('/plan', getPlan);
router.post('/order', orderLimiter, createSubscriptionOrder);
router.post('/verify', verifySubscriptionPayment);
router.get('/me', getMySubscription);

export default router;
