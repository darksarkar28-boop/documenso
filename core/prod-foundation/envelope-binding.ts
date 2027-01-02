import { AsyncLocalStorage } from 'node:async_hooks';
import { prisma } from '@documenso/prisma';
import type { Hono } from 'hono';
import { features } from '../../apps/remix/app/components/prod-studio/features';
import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import type { ProdAuthGuard, ProdPrincipal } from './prod_auth_guard';

type Feature = 'R33-F03' | 'R33-F04' | 'R33-F06';
type Context = {
  principal: ProdPrincipal;
  operation: 'read' | 'issue' | 'verify' | 'patch' | 'delete';
  patch?: Record<string, unknown>;
};
const object = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// Bind to primary envelope IDs. A tenant-wide admin role does not grant access
// to another sender's envelope. Re-evaluate the relationship on every SSE poll.
const allowed = async (feature: Feature, context: Context, inputs: Record<string, unknown>[]) => {
  const { principal, operation, patch } = context;
  const userId = Number(principal.actorId);
  const ids = inputs
    .flatMap(({ documentId, templateId }) => [documentId, ...(feature === 'R33-F06' ? [templateId] : [])])
    .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128 && !id.includes('\0'));
  if (
    !ids.length ||
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    userId > 2147483647 ||
    String(userId) !== principal.actorId
  ) {
    return new Set<Record<string, unknown>>();
  }
  const organisationId = principal.tenantId;
  const envelopes = await prisma.envelope.findMany({
    where: {
      id: { in: [...new Set(ids)] },
      deletedAt: null,
      userId,
      team: { organisationId },
      user: {
        disabled: false,
        organisationMember: {
          some: {
            organisationId,
            organisationGroupMembers: { some: { group: { organisationId, organisationRole: 'ADMIN' } } },
          },
        },
      },
    },
    select: {
      id: true,
      type: true,
      status: true,
      templateId: true,
      secondaryId: true,
      teamId: true,
      recipients:
        feature === 'R33-F04'
          ? {
              where: { role: 'SIGNER', documentDeletedAt: null },
              select: { email: true, sendStatus: true, signingStatus: true, expiresAt: true },
            }
          : false,
    },
  });
  const byId = new Map(envelopes.map((e) => [e.id, e]));
  return new Set(
    inputs.filter((input) => {
      const document = typeof input.documentId === 'string' && byId.get(input.documentId);
      if (!document || document.type !== 'DOCUMENT') {
        return false;
      }
      // The sender must be able to revoke a record after a signer or template has gone away.
      if (operation === 'delete') {
        return true;
      }
      if (feature === 'R33-F04') {
        if (operation === 'patch' && (patch?.status === 'REVOKED' || patch?.status === 'EXPIRED')) {
          return true;
        }
        if (typeof input.signerEmail !== 'string') {
          return false;
        }
        const email = input.signerEmail.toLowerCase();
        const matches = document.recipients.filter((r) => r.email.toLowerCase() === email);
        const signer = matches[0];
        if (
          matches.length !== 1 ||
          signer.sendStatus !== 'SENT' ||
          (signer.expiresAt && signer.expiresAt <= new Date())
        ) {
          return false;
        }
        const completed = patch?.status === 'COMPLETED' || (patch?.scope ?? input.scope) === 'COMPLETED_ONLY';
        return completed
          ? document.status === 'COMPLETED' && signer.signingStatus === 'SIGNED'
          : document.status === 'PENDING' && signer.signingStatus === 'NOT_SIGNED';
      }
      if (operation !== 'read' && document.status !== 'DRAFT') {
        return false;
      }
      if (feature === 'R33-F03') {
        return true;
      }
      const template = typeof input.templateId === 'string' && byId.get(input.templateId);
      return Boolean(
        template &&
          template.type === 'TEMPLATE' &&
          template.teamId === document.teamId &&
          document.templateId !== null &&
          template.secondaryId === `template_${document.templateId}`,
      );
    }),
  );
};

// A placement and its sender permissions must come from the same database
// snapshot. Restrict this path to the mounted PostgreSQL repository. A custom
// repository must still resolve its own rows before the normal binding check.
const authorizedPlacement = async (context: Context, tenantId: string, id: string): Promise<FeatureStateRow | null> => {
  const { principal, operation } = context;
  const userId = Number(principal.actorId);
  if (
    principal.tenantId !== tenantId ||
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    userId > 2147483647 ||
    String(userId) !== principal.actorId
  ) {
    return null;
  }
  const allowFinalized = operation === 'read' || operation === 'delete';
  const [row] = await prisma.$queryRaw<(Omit<FeatureStateRow, 'payload_json'> & { payload_json: string })[]>`
    SELECT p.id, p.tenant_id, p.idempotency_key, p.status, p.version, p.request_hash,
           p.payload_json::text AS payload_json, p.audit_checksum, p.deleted_at, p.created_at, p.updated_at
    FROM documenso_core_f03_state_f03 p
    JOIN "Envelope" e ON e.id = (p.payload_json->>'documentId')
    JOIN "Team" t ON t.id = e."teamId" AND t."organisationId" = p.tenant_id
    JOIN "User" u ON u.id = e."userId" AND u.disabled = false
    WHERE p.tenant_id = ${tenantId} AND p.id = ${id} AND p.deleted_at IS NULL
      AND jsonb_typeof(p.payload_json->'documentId') = 'string'
      AND e."userId" = ${userId} AND e."deletedAt" IS NULL AND e.type = 'DOCUMENT'
      AND (${allowFinalized} OR e.status = 'DRAFT')
      AND EXISTS (
        SELECT 1 FROM "OrganisationMember" m
        JOIN "OrganisationGroupMember" gm ON gm."organisationMemberId" = m.id
        JOIN "OrganisationGroup" g ON g.id = gm."groupId"
        WHERE m."userId" = u.id AND m."organisationId" = p.tenant_id
          AND g."organisationId" = p.tenant_id AND g."organisationRole" = 'ADMIN'
      )`;
  if (!row) {
    return null;
  }
  const payload = object(JSON.parse(row.payload_json));
  if (typeof payload.documentId !== 'string' || !payload.documentId.length || payload.documentId.length > 128) {
    return null;
  }
  return { ...row, payload_json: payload };
};

// The same repository serves the two URL aliases. Keep identity request-local
// even when concurrent callers share the same Studio service instance.
export const bindEnvelope = (
  app: Hono,
  feature: Feature,
  guard: ProdAuthGuard,
  repository: FeatureStateRepository,
  options?: { livePlacementLookup: boolean },
): FeatureStateRepository => {
  const scope = new AsyncLocalStorage<Context>();
  const definition = features.find((item) => item.id === feature);
  if (!definition) {
    throw new Error('Missing Studio route');
  }
  for (const path of [definition.apiPath, definition.aliasPath]) {
    const prefix = path.slice('/api/v2'.length);
    app.use(`${prefix}/*`, async (c, next) => {
      if (feature === 'R33-F04' && c.req.method === 'GET' && c.req.path.endsWith('/.well-known/jwks.json')) {
        return next();
      }
      c.header('Cache-Control', 'private, no-store');
      const auth = await guard.authenticate(
        {
          authorization: c.req.header('authorization'),
          apiKey: c.req.header('x-api-key'),
          cookie: c.req.header('cookie'),
          requestedTenantId: c.req.header('x-tenant-id'),
        },
        { requiredRole: 'admin' },
      );
      if (!auth.ok) {
        return c.json({ code: auth.code, message: auth.message }, auth.status, auth.headers);
      }
      const operation =
        c.req.method === 'POST'
          ? c.req.path.endsWith('/verify')
            ? 'verify'
            : 'issue'
          : c.req.method === 'PATCH'
            ? 'patch'
            : c.req.method === 'DELETE'
              ? 'delete'
              : 'read';
      const context: Context = { principal: auth.principal, operation };
      if (operation === 'issue' || operation === 'patch') {
        const input = object(await c.req.json().catch(() => null));
        if (!Object.keys(input).length) {
          return c.json({ code: 'INVALID_REQUEST' }, 400);
        }
        if (operation === 'issue') {
          if (typeof input.documentId !== 'string') {
            return c.json({ code: 'INVALID_REQUEST' }, 400);
          }
          if (!(await allowed(feature, context, [input])).size) {
            return c.json({ code: 'NOT_FOUND' }, 404);
          }
        } else {
          context.patch = input;
        }
      }
      return scope.run(context, next);
    });
  }
  const visible = async (rows: FeatureStateRow[]) => {
    const context = scope.getStore();
    if (!context) {
      return [];
    }
    const inputs = rows.map((row) => object(row.payload_json));
    const permitted = await allowed(feature, context, inputs);
    return rows.filter((row, index) => row.tenant_id === context.principal.tenantId && permitted.has(inputs[index]));
  };
  const findByIdForTenant: FeatureStateRepository['findByIdForTenant'] = async (tenantId, id) => {
    if (feature === 'R33-F03' && options?.livePlacementLookup) {
      const context = scope.getStore();
      return context ? authorizedPlacement(context, tenantId, id) : null;
    }
    const row = await repository.findByIdForTenant(tenantId, id);
    return row ? ((await visible([row]))[0] ?? null) : null;
  };
  return {
    ...repository,
    findByIdForTenant,
    listByTenant: async (tenant, limit) => visible(await repository.listByTenant(tenant, limit)),
    createIdempotentWithLedger: async (input) => {
      const context = scope.getStore();
      if (
        !context ||
        context.operation !== 'issue' ||
        context.principal.tenantId !== input.tenantId ||
        context.principal.actorId !== input.actorId ||
        !(await allowed(feature, context, [input.payloadJson])).size
      ) {
        throw new Error('Envelope is no longer available');
      }
      return repository.createIdempotentWithLedger(input);
    },
    softDeletePreservingLedger: async (input) => {
      if (!(await findByIdForTenant(input.tenantId, input.id))) {
        return { deleted: false, reason: 'NOT_FOUND' } as const;
      }
      return repository.softDeletePreservingLedger(input);
    },
  };
};

export async function canReadFormulaPair(principal: ProdPrincipal, documentId: string, templateId: string) {
  const input = { documentId, templateId };
  return (await allowed('R33-F06', { principal, operation: 'read' }, [input])).has(input);
}
