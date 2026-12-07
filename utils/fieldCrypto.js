/**
 * Encryption for sensitive fields stored in the database (PAN, bank account
 * number): AES-256-GCM with a key that lives only in the server environment.
 *
 * Set FIELD_ENCRYPTION_KEY to 32 random bytes, as 64 hex characters:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 *
 * Keep the key safe and backed up: data encrypted with it cannot be read
 * without it. Stored format: "v1:<iv>:<tag>:<ciphertext>", each part base64.
 */
import crypto from 'crypto';

const PREFIX = 'v1';

const loadKey = () => {
  const raw = process.env.FIELD_ENCRYPTION_KEY || '';
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  return null;
};

const isConfigured = () => loadKey() !== null;

const requireKey = () => {
  const key = loadKey();
  if (!key) {
    const err = new Error('Sensitive details cannot be saved yet: the server encryption key is not set.');
    err.statusCode = 503;
    err.code = 'ENCRYPTION_NOT_CONFIGURED';
    throw err;
  }
  return key;
};

const encrypt = (plain) => {
  if (plain === undefined || plain === null || plain === '') return '';
  const key = requireKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [PREFIX, iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':');
};

const decrypt = (stored) => {
  if (!stored) return '';
  const [prefix, iv, tag, data] = String(stored).split(':');
  if (prefix !== PREFIX || !iv || !tag || !data) throw new Error('Unrecognised encrypted value');
  const decipher = crypto.createDecipheriv('aes-256-gcm', requireKey(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
};

/** "XXXXXX1234": everything but the last `visible` characters hidden. */
const mask = (plain, visible = 4) => {
  const s = String(plain || '');
  if (s.length <= visible) return s;
  return 'X'.repeat(s.length - visible) + s.slice(-visible);
};

export default { isConfigured, encrypt, decrypt, mask };
