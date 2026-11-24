import rateLimit from "express-rate-limit";

// Limits OTP send + verify endpoints to 20 requests per 10 minutes per IP
const otpSendLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false
});

export { otpSendLimiter };
