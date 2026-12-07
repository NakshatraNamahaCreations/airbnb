import express from 'express';
import { authenticate } from '../middlewares/authMiddleware.js';
import { userLink, view } from '../controllers/invoice.controller.js';

const router = express.Router();

// A short-lived link to one of the signed-in user's invoices or credit notes.
router.get('/link', authenticate, userLink);
// The printable page. The link's signed token is the permission.
router.get('/view', view);

export default router;
