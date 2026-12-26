import { describe, expect, it } from 'vitest';

import { features } from '../../apps/remix/app/components/prod-studio/features';
import { buildStudioRequestInit, parseStudioUiState } from '../../apps/remix/app/components/prod-studio/studio-state';
import { appendAuditTransition, verifyAuditChain } from '../prod-batch-1/shared_primitives';
import { signProdBearerToken, verifyProdBearerToken } from './prod_auth_guard';

describe('Production Studio contracts', () => {
  it('assigns all 80 feature IDs exactly once with distinct same-origin paths', () => {
    expect(features.map((f) => f.id)).toEqual(
      Array.from({ length: 80 }, (_, index) => `R33-F${String(index + 1).padStart(2, '0')}`),
    );
    const paths = features.flatMap((f) => [f.apiPath, f.aliasPath]);
    for (const path of paths) {
      expect(path).toMatch(/^\/api\/v2\/documenso\/[a-z0-9-]+$/);
    }
    expect(new Set(paths).size).toBe(paths.length);
  });
  it('requires a version on DELETE and preserves tenant and key boundaries', () => {
    for (const version of [undefined, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => buildStudioRequestInit({ method: 'DELETE', tenantId: 'a', expectedVersion: version })).toThrow();
    }
    const init = buildStudioRequestInit({ method: 'DELETE', tenantId: 'a', expectedVersion: 2, apiKey: '  ' });
    expect(init.headers).toMatchObject({ 'If-Match': '"2"', 'x-tenant-id': 'a' });
    expect(init.headers).not.toHaveProperty('x-api-key');
  });
  it('distinguishes empty responses from malformed and degraded lists', () => {
    for (const body of [null, {}, { items: [{ id: 'record' }] }, { items: [{ id: '', version: 1 }] }]) {
      expect(parseStudioUiState({ httpStatus: 200, body }).kind).toBe('error');
    }
    expect(parseStudioUiState({ httpStatus: 503, body: { message: 'retry' } }).kind).toBe('degraded');
    expect(parseStudioUiState({ httpStatus: 200, body: { items: [] } }).kind).toBe('empty');
    const record = { id: 'doc', version: 1, status: 'CREATED', audit_checksum: 'hash' };
    for (const body of [{ items: [record] }, { records: [record] }]) {
      expect(parseStudioUiState({ httpStatus: 200, body })).toMatchObject({
        kind: 'success',
        records: [{ id: 'doc', version: 1, auditChecksum: 'hash' }],
      });
    }
  });
  it('rejects a changed or reordered transition history', () => {
    const start = appendAuditTransition([], {
      actorId: 'one',
      fromStatus: 'INIT',
      toStatus: 'READY',
      payloadHash: 'first',
    });
    const chain = appendAuditTransition(start, {
      actorId: 'two',
      fromStatus: 'READY',
      toStatus: 'SIGNED',
      payloadHash: 'second',
    });
    expect(verifyAuditChain(chain)).toEqual({ valid: true });
    expect(verifyAuditChain(chain.slice().reverse()).valid).toBe(false);
    expect(verifyAuditChain([{ ...chain[0], actorId: 'different' }, chain[1]])).toEqual({
      valid: false,
      brokenAtSequence: 0,
    });
  });
  it('rejects non-integer expiry, expiry at the current second and an empty role set', async () => {
    const secret = crypto.randomUUID();
    for (const exp of [1, 1.1, 2]) {
      const value = signProdBearerToken(
        { tenantId: 'a', actorId: 'sender', email: 'sender@example.org', roles: exp === 2 ? [] : ['member'], exp },
        secret,
      );
      expect(await verifyProdBearerToken(value, secret, 1000)).toBeNull();
    }
  });

  it('verifies only the canonical signature over the exact bearer payload', async () => {
    const claims = { tenantId: 'org', actorId: 'sender', email: 'sender@example.org', roles: ['member'] as ['member'] };
    const secret = crypto.randomUUID();
    const signed = signProdBearerToken({ ...claims, exp: 2 }, secret);
    expect(await verifyProdBearerToken(signed, secret, 1000)).toEqual(claims);
    expect(await verifyProdBearerToken(signed, crypto.randomUUID(), 1000)).toBeNull();
    expect(await verifyProdBearerToken(`${signed}=`, secret, 1000)).toBeNull();
  });
});
