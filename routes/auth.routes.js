import express from 'express';
import { startOtp, verifyOtp, registerUser } from '../controllers/auth.controller.js';
import { otpIpLimiter, otpPhoneLimiter, registerLimiter } from '../middlewares/rateLimit.js';

const router = express.Router();

router.post('/otp', otpIpLimiter, otpPhoneLimiter, startOtp);
router.post('/otp/verify', otpIpLimiter, verifyOtp);
// router.post('/otp/resend', auth.resendOtp);


router.post('/register', registerLimiter, registerUser);
// router.post('/login', loginUser);
// router.post('/logout', logoutUser);
// router.post('/refresh', ); token

export default router;
