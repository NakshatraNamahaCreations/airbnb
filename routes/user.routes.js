import express from 'express';
import { getMyTaxProfile, saveMyTaxProfile } from '../controllers/hostProfile.controller.js';
import { getMe, myWishlist, updateMe, becomeHost, deleteMe } from '../controllers/user.controller.js';
import { authenticate } from '../middlewares/authMiddleware.js';

const router = express.Router();

router.use(authenticate);

router.get('/me', getMe);
router.delete('/me', deleteMe);
// router.get('/my-wishlist', myWishlist);
router.get('/me/wishlists/overview', myWishlist);
// Self-serve host upgrade (KYC-gated). Declared before /me/:id so the literal
// path isn't captured as an :id.
router.post('/me/become-host', becomeHost);
router.get('/me/host-tax-profile', getMyTaxProfile);
router.put('/me/host-tax-profile', saveMyTaxProfile);
router.patch('/me/:id', updateMe);
// router.put('/:id', updateUser);

export default router;
