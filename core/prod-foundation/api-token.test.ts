import { pbkdf2Sync } from 'node:crypto';
import { deriveApiToken, generateApiToken, hashString, lookupApiToken } from '@documenso/lib/server-only/auth/hash';
import { describe, expect, it } from 'vitest';

describe('versioned API credentials', () => {
  it('uses a distinct salt and secret, with identical write and read parameters', async () => {
    const a = generateApiToken();
    const b = generateApiToken();
    expect(a).toMatch(/^api_v2_[a-f0-9]{32}_[a-f0-9]{64}$/);
    expect(a.split('_')[2]).not.toBe(b.split('_')[2]);
    expect(a.split('_')[3]).not.toBe(b.split('_')[3]);
    const hash = await deriveApiToken(a);
    expect(hash).toBe('v2:' + pbkdf2Sync(a, Buffer.from(a.split('_')[2], 'hex'), 220000, 64, 'sha512').toString('hex'));
    expect(await lookupApiToken(a)).toBe(hash);
    expect(await lookupApiToken(a.replace(/.$/, a.endsWith('f') ? 'a' : 'f'))).not.toBe(hash);
  });
  it('reads issued legacy keys without accepting them for writes', async () => {
    for (const length of [16, 32, 64, 128]) {
      const token = 'api_' + 'A'.repeat(length);
      expect(await lookupApiToken(token)).toBe(hashString(token));
      await expect(deriveApiToken(token)).rejects.toThrow();
    }
    for (const token of ['', 'api_small', 'api_' + 'B'.repeat(129), generateApiToken() + '!']) {
      expect(await lookupApiToken(token)).toBeNull();
    }
  });
});
