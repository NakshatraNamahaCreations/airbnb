import express from 'express';
// (No auth: the home screen loads featured areas before login too.)
import { getFeatured, getFeaturedById } from '../controllers/featured.controller.js';

const router = express.Router();

// router.use(authenticate);
// router.use(authorizeRoles('admin'));


// Admins create and edit featured areas at /admin/featured-areas (validated, role-gated, audited).
router.get('/', getFeatured);
router.get('/:id', getFeaturedById);
// router.put('/:id', updateFeatured);
// router.delete('/:id', deleteFeatured);


export default router;
