import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import OtpSession from '../models/otpSession.model.js';
import User from '../models/user.model.js';
import { generateToken } from '../utils/createToken.js';
import { sendOtpSms } from '../utils/sendOtpSms.js';
import { LANGUAGES } from '../constants/enums.js';
import { releaseIfDeleted, findEmailOwner } from '../services/userStatus.service.js';
import { normalizeIndianMobile, phoneDigits } from '../utils/phone.js';
import { reviewOtpFor } from '../utils/reviewLogins.js';

const OTP_TTL_MIN = 10;
const MAX_ATTEMPTS = 5;

// 6 digits from a cryptographic source.
const generateOtp = () => String(crypto.randomInt(100000, 1000000));
const minutesFromNow = (m) => new Date(Date.now() + m * 60 * 1000);

/**
 * The phone in the one form used for sessions and accounts: 10 digits.
 * Store-review numbers (see utils/reviewLogins.js) are kept as typed digits,
 * since they are not real mobile numbers. Null when it isn't usable.
 * Start, verify and register all use this, so they find the same session.
 */
const canonicalPhone = (raw) => {
  const digits = phoneDigits(raw);
  if (reviewOtpFor(digits)) return digits;
  return normalizeIndianMobile(raw);
};

const invalidPhone = (res) =>
  res.status(422).json({ ok: false, code: 'invalid_phone', message: 'Enter a valid 10-digit Indian mobile number' });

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

const startOtp = async(req, res) => {
  try {
    if (!req.body?.phone) {
      return res.status(422).json({ message: 'phone required' });
    }
    const phone = canonicalPhone(req.body.phone);
    if (!phone) return invalidPhone(res);

    // Expire any previous pending sessions for this phone.
    await OtpSession.updateMany(
      { phone, status: 'pending' },
      { $set: { status: 'expired' } },
    );

    // Store-review accounts get a fixed OTP and skip the SMS gateway entirely.
    const reviewOtp = reviewOtpFor(phone);
    const isReviewPhone = Boolean(reviewOtp);
    const otp = reviewOtp || generateOtp();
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
    if (!sessionId || !req.body?.phone || !otp) {
      return res.status(400).json({ ok: false, message: 'sessionId, phone, otp required' });
    }
    const phone = canonicalPhone(req.body.phone);
    if (!phone) return invalidPhone(res);

    // Claim one attempt before checking the code. Counting first, in one
    // atomic step, means parallel guesses can't share a single attempt.
    const sess = await OtpSession.findOneAndUpdate(
      { sessionId, phone, status: 'pending', attempts: { $lt: MAX_ATTEMPTS } },
      { $inc: { attempts: 1 } },
      { new: true },
    ).lean();

    if (!sess) {
      const current = await OtpSession.findOne({ sessionId, phone }).lean();
      if (!current) return res.status(400).json({ ok: false, message: 'invalid_session' });
      if (current.status !== 'pending') {
        return res.status(400).json({ ok: false, message: `session_not_pending:${current.status}` });
      }
      // Out of attempts.
      await OtpSession.updateOne({ _id: current._id, status: 'pending' }, { $set: { status: 'expired' } });
      return res.status(429).json({ ok: false, message: 'too_many_attempts' });
    }

    if (new Date() > new Date(sess.expiresAt)) {
      await OtpSession.updateOne({ _id: sess._id }, { $set: { status: 'expired' } });
      return res.status(400).json({ ok: false, message: 'otp_expired' });
    }

    const ok = await bcrypt.compare(String(otp), sess.otpHash);
    if (!ok) {
      return res.status(400).json({ ok: false, message: 'otp_incorrect', attemptsLeft: Math.max(0, MAX_ATTEMPTS - sess.attempts) });
    }

    // Success: only one request can move the session to verified.
    const marked = await OtpSession.updateOne(
      { _id: sess._id, status: 'pending' },
      { $set: { status: 'verified', verifiedAt: new Date() } },
    );
    if (!marked.modifiedCount) {
      return res.status(400).json({ ok: false, message: 'session_not_pending:verified' });
    }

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
    if (!sessionId || !req.body?.phone || !name || !dateOfBirth || !email) {
      return res.status(422).json({ message: 'sessionId, phone, name, dateOfBirth, email required' });
    }
    const phone = canonicalPhone(req.body.phone);
    if (!phone) return invalidPhone(res);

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
