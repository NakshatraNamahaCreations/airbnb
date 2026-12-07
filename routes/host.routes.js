import express from 'express';
import { authenticate, authorizeRoles } from '../middlewares/authMiddleware.js';
import { myHostBookings, myEarnings } from '../controllers/payout.controller.js';

const router = express.Router();

router.use(authenticate, authorizeRoles('host'));

// Bookings at the host's own listings, with what they earn from each.
router.get('/me/bookings', myHostBookings);
// What the host is owed and has been paid.
router.get('/me/earnings', myEarnings);

export default router;
