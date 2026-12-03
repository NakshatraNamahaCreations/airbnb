import express from 'express';
import { presignListingImages, presignAvatar } from '../controllers/upload.controller.js';
import { authenticate, authenticateAdmin } from '../middlewares/authMiddleware.js';

const router = express.Router();

// Admin uploads listing images (admins create listings on behalf of hosts).
router.post('/presign', authenticateAdmin, presignListingImages);

// Host self-serve image uploads (controller already keys by req.userId).
router.post('/me/presign', authenticate, presignListingImages);

// Profile photo upload for the signed-in user.
router.post('/me/avatar', authenticate, presignAvatar);

export default router;
