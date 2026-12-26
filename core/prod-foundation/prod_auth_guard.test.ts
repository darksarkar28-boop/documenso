import { parseSigned, serializeSigned } from 'hono/utils/cookie';
import { describe, expect, it } from 'vitest';

import { createProdAuthGuard, type ProdApiTokenLookupRecord, signProdBearerToken } from './prod_auth_guard';

const TEST_SECRET = 'documenso-prod-signing-secret-32bytes-minimum';
// An independent stored-token vector catches changes to the lookup algorithm or encoding.
// Reproduce with: printf %s api_0123456789abcdef | sha512sum
const RAW_API_KEY = 'api_0123456789abcdef';
const HASHED_API_KEY =
  '6653e4add3fdcf1bfa1ff132c8ef1ba4620a19f2d08c538c6de18c2bfdd3be268ab00992d9b89077423b6fc4bfab485d56b25201d8dd2871cec49c779dd2b2ec';

const MOCK_DB_API_TOKEN: ProdApiTokenLookupRecord = {
  id: 101,
  token: HASHED_API_KEY,
  expires: null,
  teamId: 12,
  userId: 7,
  team: {
    id: 12,
    organisationId: 'org_alpha',
    organisation: {
      id: 'org_alpha',
      owner: {
        id: 7,
        email: 'owner@alpha.example',
        disabled: false,
      },
    },
  },
  user: {
    id: 7,
    email: 'owner@alpha.example',
    disabled: false,
  },
};

const createGuard = () => {
  return createProdAuthGuard({
    findApiTokenByHash: (hashedToken) => {
      if (hashedToken === HASHED_API_KEY) {
        return Promise.resolve(MOCK_DB_API_TOKEN);
      }
      return Promise.resolve(null);
    },
    resolveSessionCookie: async (cookie) => (await parseSigned(cookie, TEST_SECRET, 'sessionId')).sessionId || null,
    findSessionMembership: (sessionToken) => {
      if (sessionToken === 'sess_valid_admin') {
        return Promise.resolve({
          userId: 9,
          email: 'admin@alpha.example',
          disabled: false,
          tenantId: 'org_alpha',
          roles: ['admin'],
        });
      }
      if (sessionToken === 'sess_empty_roles') {
        return Promise.resolve({
          userId: 10,
          email: 'noroles@alpha.example',
          disabled: false,
          tenantId: 'org_alpha',
          roles: [],
        });
      }
      return Promise.resolve(null);
    },
    getSigningSecret: () => TEST_SECRET,
    now: () => new Date('2026-12-18T12:00:00.000Z'),
  });
};

describe('core/prod-foundation/prod_auth_guard', () => {
  it('authenticates valid DB API key and enforces Cache-Control: no-store', async () => {
    const guard = createGuard();
    const res = await guard.authenticate(
      {
        authorization: `Bearer ${RAW_API_KEY}`,
      },
      {
        requiredRole: 'member',
        expectedTenantId: 'org_alpha',
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.principal.tenantId).toBe('org_alpha');
      expect(res.principal.actorId).toBe('7');
      expect(res.principal.authMethod).toBe('api_key');
      expect(res.headers['Cache-Control']).toBe('no-store');
    }

    const options = { requiredRole: 'member' as const, expectedTenantId: 'org_alpha' };
    expect(await guard.authenticate({ apiKey: RAW_API_KEY }, options)).toMatchObject({
      ok: true,
      principal: { actorId: '7', teamId: 12, tenantId: 'org_alpha' },
    });
    for (const apiKey of ['api_0123456789abcdeg', HASHED_API_KEY, 'api_']) {
      expect(await guard.authenticate({ apiKey }, options)).toMatchObject({
        ok: false,
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
  });

  it('rejects spoofed-only identity/role headers with 401 UNAUTHENTICATED', async () => {
    const guard = createGuard();
    const res = await guard.authenticate(
      {
        requestedTenantId: 'org_alpha',
        spoofedRolesHeader: 'admin',
        spoofedPermissionsHeader: '*',
      },
      {
        requiredRole: 'viewer',
      },
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(401);
      expect(res.code).toBe('UNAUTHENTICATED');
      expect(res.headers['Cache-Control']).toBe('no-store');
    }
  });

  it('rejects cross-tenant header mismatch and cross-tenant resource access with 403', async () => {
    const guard = createGuard();

    const headerMismatch = await guard.authenticate(
      {
        authorization: `Bearer ${RAW_API_KEY}`,
        requestedTenantId: 'org_beta',
      },
      {
        requiredRole: 'member',
      },
    );
    expect(headerMismatch.ok).toBe(false);
    if (!headerMismatch.ok) {
      expect(headerMismatch.status).toBe(403);
      expect(headerMismatch.code).toBe('TENANT_HEADER_MISMATCH');
    }

    const tenantMismatch = await guard.authenticate(
      {
        authorization: `Bearer ${RAW_API_KEY}`,
      },
      {
        requiredRole: 'member',
        expectedTenantId: 'org_beta',
      },
    );
    expect(tenantMismatch.ok).toBe(false);
    if (!tenantMismatch.ok) {
      expect(tenantMismatch.status).toBe(403);
      expect(tenantMismatch.code).toBe('TENANT_MISMATCH');
    }
  });

  it('rejects empty roles and insufficient role privileges with 403 FORBIDDEN_ROLE', async () => {
    const guard = createGuard();

    const emptyRoles = await guard.authenticate(
      {
        cookie: await serializeSigned('sessionId', 'sess_empty_roles', TEST_SECRET),
      },
      {
        requiredRole: 'viewer',
      },
    );
    expect(emptyRoles.ok).toBe(false);
    if (!emptyRoles.ok) {
      expect(emptyRoles.status).toBe(403);
      expect(emptyRoles.code).toBe('FORBIDDEN_ROLE');
    }

    const viewerToken = signProdBearerToken(
      {
        tenantId: 'org_alpha',
        actorId: 'u_viewer',
        email: 'viewer@alpha.example',
        roles: ['viewer'],
        exp: Math.floor(Date.parse('2026-12-18T13:00:00.000Z') / 1000),
      },
      TEST_SECRET,
    );

    const lowRole = await guard.authenticate(
      {
        authorization: `Bearer ${viewerToken}`,
      },
      {
        requiredRole: 'admin',
      },
    );
    expect(lowRole.ok).toBe(false);
    if (!lowRole.ok) {
      expect(lowRole.status).toBe(403);
      expect(lowRole.code).toBe('FORBIDDEN_ROLE');
    }
  });

  it('rejects tampered or expired HMAC bearer tokens with 401 UNAUTHENTICATED', async () => {
    const guard = createGuard();
    const expiredToken = signProdBearerToken(
      {
        tenantId: 'org_alpha',
        actorId: 'u_1',
        email: 'u1@alpha.example',
        roles: ['admin'],
        exp: Math.floor(Date.parse('2026-12-18T11:00:00.000Z') / 1000),
      },
      TEST_SECRET,
    );

    const expiredRes = await guard.authenticate(
      {
        authorization: `Bearer ${expiredToken}`,
      },
      {
        requiredRole: 'viewer',
      },
    );
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) {
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.code).toBe('UNAUTHENTICATED');
    }

    const tamperedRes = await guard.authenticate(
      {
        authorization: `Bearer ${expiredToken}tampered`,
      },
      {
        requiredRole: 'viewer',
      },
    );
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.status).toBe(401);
      expect(tamperedRes.code).toBe('UNAUTHENTICATED');
    }
  });

  it('requires a verified cookie and never falls back from invalid or mixed credentials', async () => {
    const guard = createGuard();
    const cookie = await serializeSigned('sessionId', 'sess_valid_admin', TEST_SECRET);
    const options = { requiredRole: 'admin' as const };
    expect(await guard.authenticate({ cookie }, options)).toMatchObject({
      ok: true,
      principal: { actorId: '9', authMethod: 'session_cookie' },
    });
    for (const headers of [
      { cookie: 'session_token=sess_valid_admin' },
      { cookie: 'sessionId=sess_valid_admin' },
      { cookie: await serializeSigned('sessionId', 'sess_valid_admin', crypto.randomUUID()) },
      { cookie, authorization: 'Bearer invalid' },
      { cookie, apiKey: '  ' },
      { cookie, apiKey: RAW_API_KEY, authorization: `Bearer ${RAW_API_KEY}` },
    ]) {
      expect(await guard.authenticate(headers, options)).toMatchObject({ ok: false, status: 401 });
    }
  });
});
