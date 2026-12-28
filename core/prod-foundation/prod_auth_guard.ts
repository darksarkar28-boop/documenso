import { createHmac, timingSafeEqual } from 'node:crypto';
import { hashString, lookupApiToken } from '@documenso/lib/server-only/auth/hash';

export type ProdRole = 'viewer' | 'member' | 'manager' | 'admin';

export type ProdPrincipal = {
  tenantId: string;
  actorId: string;
  email: string;
  roles: ProdRole[];
  authMethod: 'api_key' | 'session_cookie' | 'hmac_bearer';
  teamId?: number;
  organisationId?: string;
};

export type ProdApiTokenLookupRecord = {
  id: number;
  token: string;
  roles?: ProdRole[];
  expires: Date | null;
  teamId: number;
  userId: number | null;
  team: {
    id: number;
    organisationId: string;
    organisation: {
      id: string;
      owner: {
        id: number;
        email: string;
        disabled: boolean;
      };
    };
  };
  user: {
    id: number;
    email: string;
    disabled: boolean;
  } | null;
};

export type ProdMembershipRecord = {
  userId: number;
  email: string;
  disabled: boolean;
  tenantId: string;
  roles: ProdRole[];
};

export type ProdAuthDependencies = {
  findApiTokenByHash: (hashedToken: string) => Promise<ProdApiTokenLookupRecord | null>;
  resolveSessionCookie?: (cookie: string) => Promise<string | null>;
  findSessionMembership: (sessionToken: string, tenantId?: string) => Promise<ProdMembershipRecord | null>;
  getSigningSecret: () => string;
  now?: () => Date;
};

export type ProdAuthHeaders = {
  authorization?: string | null;
  apiKey?: string | null;
  cookie?: string | null;
  requestedTenantId?: string | null;
  spoofedRolesHeader?: string | null;
  spoofedPermissionsHeader?: string | null;
};

export type ProdAuthFailureCode =
  | 'UNAUTHENTICATED'
  | 'TENANT_MISMATCH'
  | 'TENANT_HEADER_MISMATCH'
  | 'FORBIDDEN_ROLE'
  | 'MISCONFIGURED_SECRET';

export type ProdAuthResult =
  | {
      ok: true;
      principal: ProdPrincipal;
      headers: Record<string, string>;
    }
  | {
      ok: false;
      status: 401 | 403 | 500;
      code: ProdAuthFailureCode;
      message: string;
      headers: Record<string, string>;
    };

const ROLE_RANK: Record<ProdRole, number> = {
  viewer: 1,
  member: 2,
  manager: 3,
  admin: 4,
};

const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
};

// Use the same index as createApiToken for randomly generated Documenso API tokens.
export const hashApiTokenSha512 = hashString;

export const signProdBearerToken = (
  payload: {
    tenantId: string;
    actorId: string;
    email: string;
    roles: ProdRole[];
    exp: number;
  },
  secret: string,
): string => {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded, 'utf8').digest('base64url');
  return `v1.${encoded}.${signature}`;
};

export const verifyProdBearerToken = async (
  token: string,
  secret: string,
  nowMs: number,
): Promise<{
  tenantId: string;
  actorId: string;
  email: string;
  roles: ProdRole[];
} | null> => {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return null;
  }

  const encoded = parts[1];
  const providedSig = parts[2];
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]{43}$/.test(providedSig)) {
    return null;
  }
  const signature = Buffer.from(providedSig, 'base64url');
  if (signature.toString('base64url') !== providedSig) {
    return null;
  }

  // Avoid importing a CryptoKey and dispatching to the worker pool for
  // every small, authenticated HTTP read. Still verify every signature.
  const expected = createHmac('sha256', secret).update(encoded, 'ascii').digest();
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      tenantId?: unknown;
      actorId?: unknown;
      email?: unknown;
      roles?: unknown;
      exp?: unknown;
    };

    if (
      typeof decoded.tenantId !== 'string' ||
      decoded.tenantId.length === 0 ||
      typeof decoded.actorId !== 'string' ||
      decoded.actorId.length === 0 ||
      typeof decoded.email !== 'string' ||
      !Array.isArray(decoded.roles) ||
      typeof decoded.exp !== 'number' ||
      !Number.isSafeInteger(decoded.exp) ||
      decoded.exp * 1000 <= nowMs
    ) {
      return null;
    }

    const validRoles = decoded.roles.filter(
      (role): role is ProdRole => role === 'viewer' || role === 'member' || role === 'manager' || role === 'admin',
    );

    if (validRoles.length !== decoded.roles.length || !validRoles.length) {
      return null;
    }
    return {
      tenantId: decoded.tenantId,
      actorId: decoded.actorId,
      email: decoded.email,
      roles: validRoles,
    };
  } catch {
    return null;
  }
};

const hasMinimumRole = (roles: readonly ProdRole[], requiredRole: ProdRole): boolean => {
  if (roles.length === 0) {
    return false;
  }

  const requiredRank = ROLE_RANK[requiredRole];
  return roles.some((role) => ROLE_RANK[role] >= requiredRank);
};

export const createProdAuthGuard = (deps: ProdAuthDependencies) => {
  const nowFn = deps.now ?? (() => new Date());

  const authenticate = async (
    headers: ProdAuthHeaders,
    options: {
      requiredRole: ProdRole;
      expectedTenantId?: string;
    },
  ): Promise<ProdAuthResult> => {
    const signingSecret = deps.getSigningSecret();
    if (!signingSecret || signingSecret.trim().length < 32) {
      return {
        ok: false,
        status: 500,
        code: 'MISCONFIGURED_SECRET',
        message: 'Server signing secret is missing or below minimum entropy length',
        headers: NO_STORE_HEADERS,
      };
    }

    const authHeader = headers.authorization?.trim() ?? '';
    const explicitApiKey = headers.apiKey?.trim() ?? '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const rawApiKey = explicitApiKey || (authHeader.startsWith('api_') ? authHeader : '');
    const sessionToken =
      headers.authorization == null && headers.apiKey == null && headers.cookie
        ? deps.resolveSessionCookie
          ? await deps.resolveSessionCookie(headers.cookie)
          : null
        : null;

    let principal: ProdPrincipal | null = null;
    const nowDate = nowFn();

    if (headers.apiKey == null && bearerToken.startsWith('v1.')) {
      const verified = await verifyProdBearerToken(bearerToken, signingSecret, nowDate.getTime());
      if (verified) {
        principal = {
          tenantId: verified.tenantId,
          actorId: verified.actorId,
          email: verified.email,
          roles: verified.roles,
          authMethod: 'hmac_bearer',
        };
      }
    }

    if (
      !principal &&
      (headers.authorization == null || headers.apiKey == null) &&
      (rawApiKey || (bearerToken && !bearerToken.startsWith('v1.')))
    ) {
      const candidateKey = rawApiKey || bearerToken;
      const hash = await lookupApiToken(candidateKey);
      const record = hash ? await deps.findApiTokenByHash(hash) : null;

      if (record) {
        const effectiveUser = record.user ?? record.team.organisation.owner;
        const isExpired = record.expires !== null && record.expires.getTime() <= nowDate.getTime();
        const isDisabled = effectiveUser.disabled || record.team.organisation.owner.disabled;

        if (!isExpired && !isDisabled) {
          principal = {
            tenantId: record.team.organisationId,
            actorId: String(effectiveUser.id),
            email: effectiveUser.email,
            roles: record.roles ?? (effectiveUser.id === record.team.organisation.owner.id ? ['admin'] : ['member']),
            authMethod: 'api_key',
            teamId: record.teamId,
            organisationId: record.team.organisationId,
          };
        }
      }
    }

    if (!principal && sessionToken) {
      const membership = await deps.findSessionMembership(
        sessionToken,
        options.expectedTenantId ?? headers.requestedTenantId?.trim(),
      );
      if (membership && !membership.disabled) {
        principal = {
          tenantId: membership.tenantId,
          actorId: String(membership.userId),
          email: membership.email,
          roles: membership.roles,
          authMethod: 'session_cookie',
        };
      }
    }

    if (!principal) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHENTICATED',
        message: 'Valid API key, verified bearer token, or session cookie is required',
        headers: NO_STORE_HEADERS,
      };
    }

    if (headers.requestedTenantId && headers.requestedTenantId.trim() !== principal.tenantId) {
      return {
        ok: false,
        status: 403,
        code: 'TENANT_HEADER_MISMATCH',
        message: 'Requested tenant header does not match authenticated tenant scope',
        headers: NO_STORE_HEADERS,
      };
    }

    if (options.expectedTenantId && options.expectedTenantId !== principal.tenantId) {
      return {
        ok: false,
        status: 403,
        code: 'TENANT_MISMATCH',
        message: 'Cross-tenant access denied',
        headers: NO_STORE_HEADERS,
      };
    }

    if (!hasMinimumRole(principal.roles, options.requiredRole)) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_ROLE',
        message: `Insufficient role privileges; requires at least "${options.requiredRole}"`,
        headers: NO_STORE_HEADERS,
      };
    }

    return {
      ok: true,
      principal,
      headers: NO_STORE_HEADERS,
    };
  };

  return {
    authenticate,
  };
};

export type ProdAuthGuard = ReturnType<typeof createProdAuthGuard>;
