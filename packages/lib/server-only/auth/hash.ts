import { compareSync as bcryptCompareSync, hashSync as bcryptHashSync } from '@node-rs/bcrypt';
import crypto from 'crypto';

import { SALT_ROUNDS } from '../../constants/auth';

/**
 * @deprecated Use the methods built into `bcrypt` instead
 */
export const hashSync = (password: string) => {
  return bcryptHashSync(password, SALT_ROUNDS);
};

export const compareSync = (password: string, hash: string) => {
  return bcryptCompareSync(password, hash);
};

export const hashString = (input: string) => {
  return crypto.createHash('sha512').update(input).digest('hex');
};

// A public random salt travels with each bearer secret so lookup needs one
// indexed read. Keep the format version tied to the KDF parameters.
const tokenPattern = /^api_v2_([a-f0-9]{32})_([a-f0-9]{64})$/;

export const generateApiToken = () =>
  `api_v2_${crypto.randomBytes(16).toString('hex')}_${crypto.randomBytes(32).toString('hex')}`;

export const deriveApiToken = (token: string): Promise<string> => {
  const parts = tokenPattern.exec(token);
  if (!parts) {
    return Promise.reject(new Error('Invalid v2 API token'));
  }
  const salt = Buffer.from(parts[1], 'hex');
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(token, salt, 220_000, 64, 'sha512', (error, key) => {
      if (error) {
        reject(error);
      } else {
        resolve(`v2:${key.toString('hex')}`);
      }
    });
  });
};

export const lookupApiToken = async (token: string): Promise<string | null> => {
  if (tokenPattern.test(token)) {
    return deriveApiToken(token);
  }
  // Only legacy random credentials can match an unprefixed row. Updating
  // those rows on read would invalidate outstanding embedding signatures.
  if (!/^api_[A-Za-z0-9_-]{16,128}$/.test(token)) {
    return null;
  }
  const digest = await crypto.webcrypto.subtle.digest('SHA-512', new TextEncoder().encode(token));
  return Buffer.from(digest).toString('hex');
};
