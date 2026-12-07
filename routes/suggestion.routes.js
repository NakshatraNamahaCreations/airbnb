import express from 'express';
import { authenticateAny } from '../middlewares/authMiddleware.js';
import { getSuggested, getSuggestedById } from '../controllers/suggestion.controller.js';

const router = express.Router();

// Reads are open to signed-in users (the app's home screen uses them).
router.get('/', authenticateAny, getSuggested);
router.get('/:id', authenticateAny, getSuggestedById);

// Admins create and edit destinations at /admin/suggested-destinations
// (validated, role-gated, audited).

export default router;
