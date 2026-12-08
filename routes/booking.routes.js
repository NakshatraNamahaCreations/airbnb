import express from 'express';
import {
  quoteBooking,
  createBookingOrder,
  verifyBookingPayment,
  cancelBookingByGuest,
  cancelPreview,
  getAllBookings,
  getBookingById,
  bookingHistory,
} from '../controllers/booking.controller.js';
import { authenticate } from '../middlewares/authMiddleware.js';
import { orderLimiter } from '../middlewares/rateLimit.js';

const router = express.Router();

router.use(authenticate);

// New Razorpay flow
router.post('/quote', quoteBooking);
router.post('/order', orderLimiter, createBookingOrder);
router.post('/verify', verifyBookingPayment);
router.post('/:bookingId/cancel', cancelBookingByGuest);
router.get('/:bookingId/cancel-preview', cancelPreview);

// Reads (scoped to caller)
router.get('/history', bookingHistory);
router.get('/', getAllBookings);
router.get('/:id', getBookingById);

// Bookings are changed only through /verify and /cancel (and by admins under
// /admin/bookings/*): there is no direct update or delete for guests.

export default router;
