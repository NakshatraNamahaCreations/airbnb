import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import OtpSession from '../models/otpSession.model.js';
import User from '../models/user.model.js';
import { generateToken } from '../utils/createToken.js';
import { sendOtpSms } from '../utils/sendOtpSms.js';
import { LANGUAGES } from '../constants/enums.js';
import { releaseIfDeleted, findEmailOwner } from '../services/userStatus.service.js';

const OTP_LEN = 6;
const OTP_TTL_MIN = 10;       // dev TTL
const MAX_ATTEMPTS = 5;

// Fixed-OTP test accounts for app-store review (Google Play / App Store).
// These phones bypass real SMS and always use the mapped OTP. They behave like
// any other user once verified. Keep this list tiny and review-only.
const REVIEW_OTPS = {
  '1234567890': '123456',
};

const generateOtp = () => String(Math.floor(10 ** (OTP_LEN - 1) + Math.random() * 9 * 10 ** (OTP_LEN - 1)));
const minutesFromNow = (m) => new Date(Date.now() + m * 60 * 1000);

/**
 * The account that owns this phone for login purposes. Deleted accounts never
 * count (their phone is released), so the person can register again.
 */
const findLoginAccount = async (phone) => {
  const user = await User.findOne({ phone }).lean();
  if (!user) return null;
  if (user.status === 'deleted') {
    await releaseIfDeleted(user);
    return null;
  }
  return user;
};

const suspendedResponse = (res) =>
  res.status(403).json({ ok: false, code: 'user_suspended', message: 'user_suspended' });

const normalizePhone = (phone) => phone?.replace(/\s+/g, '') || '';
const normalizeIndianMobile = (raw) => {
  const digits = String(raw || '').replace(/\D/g, ''); // drop spaces/+ etc.
  let n = digits;
  if (n.startsWith('91') && n.length === 12) n = n.slice(2); // strip country code
  if (n.startsWith('0') && n.length === 11) n = n.slice(1); // strip trunk 0
  if (!/^[6-9]\d{9}$/.test(n)) return null; // invalid
  return n; // store as 10-digit local
  // or return `+91${n}` to store in E.164
};







const startOtp = async(req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) {
      return res.status(422).json({ message: 'phone required' });
    }
    const normalizedPhone = normalizeIndianMobile(phone);

    // Expire any previous pending sessions for this phone (optional safety)
    await OtpSession.updateMany(
      { phone, status: 'pending' },
      { $set: { status: 'expired' } },
    );

    // Review/test accounts get a fixed OTP and skip the SMS gateway entirely.
    const isReviewPhone = Object.prototype.hasOwnProperty.call(REVIEW_OTPS, phone);
    const otp = isReviewPhone ? REVIEW_OTPS[phone] : generateOtp();
    const otpHash = await bcrypt.hash(otp, 10);
    const sessionId = uuidv4();

    await OtpSession.create({
      sessionId,
      phone,
      otpHash,
      status: 'pending',
      attempts: 0,
      expiresAt: minutesFromNow(OTP_TTL_MIN),
    });

    if (!isReviewPhone) {
      try {
        await sendOtpSms(phone, otp);
      } catch (smsErr) {
        // SMS provider down or timing out: say so instead of a generic 500,
        // and drop the session since its OTP never reached the user.
        await OtpSession.updateOne({ sessionId }, { $set: { status: 'expired' } });
        console.error('startOtp sms error:', smsErr.message);
        return res.status(503).json({ ok: false, code: 'sms_unavailable', message: 'sms_unavailable' });
      }
    }

    const payload = { sessionId, expiresInMinutes: OTP_TTL_MIN };

    

    return res.status(200).json({ data: payload });
  } catch (err) {
    console.error('startOtp error:', err);
    return res.status(500).json({ ok: false, message: 'internal_error' });
  }
};










/**
 * POST /auth/verify-otp
 * body: { sessionId, phone, otp }
 * success:
 *  - if user exists -> { ok:true, isNew:false, userPreview:{ name,email,dateOfBirth,phone } }
 *  - if no user     -> { ok:true, isNew:true, required:['name','dateOfBirth','email'], phone }
 */
const verifyOtp = async(req, res) => {
  try {
    const { sessionId, otp } = req.body || {};
    const phone = normalizePhone(req.body?.phone);
    if (!sessionId || !phone || !otp) {
      return res.status(400).json({ ok: false, message: 'sessionId, phone, otp required' });
    }

    const sess = await OtpSession.findOne({ sessionId, phone }).lean();
   
    if (!sess) return res.status(400).json({ ok: false, message: 'invalid_session' });

    if (sess.status !== 'pending') {
      return res.status(400).json({ ok: false, message: `session_not_pending:${sess.status}` });
    }

    if (new Date() > new Date(sess.expiresAt)) {
      // mark expired (best-effort)
      await OtpSession.updateOne({ _id: sess._id }, { $set: { status: 'expired' } });
      return res.status(400).json({ ok: false, message: 'otp_expired' });
    }

    if (sess.attempts >= MAX_ATTEMPTS) {
      await OtpSession.updateOne({ _id: sess._id }, { $set: { status: 'expired' } });
      return res.status(429).json({ ok: false, message: 'too_many_attempts' });
    }

    const ok = await bcrypt.compare(String(otp), sess.otpHash);
    if (!ok) {
      await OtpSession.updateOne({ _id: sess._id }, { $inc: { attempts: 1 } });
      return res.status(400).json({ ok: false, message: 'otp_incorrect', attemptsLeft: Math.max(0, MAX_ATTEMPTS - (sess.attempts + 1)) });
    }

    // success: mark verified
    await OtpSession.updateOne(
      { _id: sess._id },
      { $set: { status: 'verified', verifiedAt: new Date() } },
    );

    const existing = await findLoginAccount(phone);

    if (existing?.status === 'suspended') {
      return suspendedResponse(res);
    }

    if (existing) {
      const user = {
        id: existing._id,
        name: existing.name || '',
        email: existing.email || '',
        dateOfBirth: existing.dateOfBirth || '',
        phone: existing.phone,
        roles: existing.roles || [],
        language: existing.language || 'en',
      };

      const token = generateToken(existing._id, existing.roles, existing.email, existing.tokenVersion ?? 0);
      return res.status(200).json({ data: { token, isNew: false, user } });
    }

    // no user -> mobile should show form for name, dateOfBirth, email
    return res.status(200).json({
      data: {
        isNew: true,
        required: ['name', 'dateOfBirth', 'email'],
        phone,
      },
    });
  } catch (err) {
    console.error('verifyOtp error:', err);
    return res.status(500).json({ ok: false, message: 'internal_error' });
  }
};













/**
 * POST /auth/create-user
 * body: { sessionId, phone, name, dateOfBirth, email }
 * Requires the session to be 'verified'. Creates the user and consumes the session.
 */
const registerUser = async(req, res) => {
  try {
    const { sessionId, name, dateOfBirth, email } = req.body || {};
    // Optional; anything unsupported falls back to English.
    const language = LANGUAGES.includes(req.body?.language) ? req.body.language : 'en';
    const phone = normalizePhone(req.body?.phone);
    if (!sessionId || !phone || !name || !dateOfBirth || !email) {
      return res.status(422).json({ message: 'sessionId, phone, name, dateOfBirth, email required' });
    }

    const sess = await OtpSession.findOne({ sessionId, phone }).lean();
    if (!sess) return res.status(400).json({ ok: false, message: 'invalid_session' });
    if (sess.status !== 'verified') return res.status(400).json({ ok: false, message: `session_not_verified:${sess.status}` });
    if (new Date() > new Date(sess.expiresAt)) {
      await OtpSession.updateOne({ _id: sess._id }, { $set: { status: 'expired' } });
      return res.status(400).json({ ok: false, message: 'session_expired' });
    }

    const existing = await findLoginAccount(phone);
    if (existing?.status === 'suspended') {
      return suspendedResponse(res);
    }
    if (existing) {
      // consume session anyway to avoid reuse
      await OtpSession.updateOne({ _id: sess._id }, { $set: { status: 'consumed' } });
      const token = generateToken(existing._id, existing.roles, existing.email, existing.tokenVersion ?? 0);
      return res.status(200).json({
        data: {
          token,
          isNew: false,
          alreadyExists: true,
          user: {
            id: existing._id,
            name: existing.name || '',
            email: existing.email || '',
            dateOfBirth: existing.dateOfBirth || '',
            phone: existing.phone,
            roles: existing.roles || [],
            language: existing.language || 'en',
          },
        },
      });
    }

    // Email must not belong to another active or suspended account.
    if (await findEmailOwner(email)) {
      return res.status(409).json({ ok: false, code: 'email_in_use', message: 'email_in_use' });
    }

    const created = await User.create({
      phone,
      name,
      email,
      dateOfBirth,
      language,
      roles: ['guest'],
      hostProfile: { isHost: false, status: 'pending', listings: [], documents: [] },
    });

    // mark session consumed
    await OtpSession.updateOne({ _id: sess._id }, { $set: { status: 'consumed' } });

    const token = generateToken(created._id, created.roles, created.email, created.tokenVersion ?? 0);
    return res.status(201).json({
      data: {
        token,
        isNew: true,
        user: {
          id: created._id,
          name: created.name,
          email: created.email,
          dateOfBirth: created.dateOfBirth,
          phone: created.phone,
          roles: created.roles,
          language: created.language,
        },
      },
    });
  } catch (err) {
    // Lost a race with another signup using the same phone/email.
    if (err?.code === 11000) {
      const field = Object.keys(err.keyPattern || {})[0];
      const code = field === 'email' ? 'email_in_use' : 'phone_in_use';
      return res.status(409).json({ ok: false, code, message: code });
    }
    console.error('createUser error:', err);
    return res.status(500).json({ ok: false, message: 'internal_error' });
  }
};






export { startOtp, verifyOtp, registerUser };
