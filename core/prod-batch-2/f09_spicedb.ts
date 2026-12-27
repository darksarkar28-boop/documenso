import { prisma } from '@documenso/prisma';
import { z } from 'zod';
import type { FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import { computePayloadHash } from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import { progressHistory } from '../prod-foundation/progress';
import { computeTupleProofDigest, evaluateRebacTupleDecision, f09CreateSchema } from './f09_rebac_isolation';

export type SpiceEnvironment = Record<string, string | undefined>;
const answer = z.object({
  permissionship: z.enum([
    'PERMISSIONSHIP_HAS_PERMISSION',
    'PERMISSIONSHIP_NO_PERMISSION',
    'PERMISSIONSHIP_CONDITIONAL_PERMISSION',
  ]),
  checkedAt: z.object({ token: z.string().min(1).max(4096) }),
});

// Namespacing both ends prevents equal resource IDs in different tenants from sharing a tuple.
export const spiceObject = (tenantId: string, objectType: string, id: string) => ({
  objectType,
  objectId: computePayloadHash({ tenantId, objectType, id }),
});

const isBound = async (principal: ProdPrincipal, namespace: string, id: string) => {
  const organisationId = principal.tenantId;
  const userId = Number(principal.actorId);
  if (!Number.isInteger(userId) || userId < 1 || userId > 2147483647 || String(userId) !== principal.actorId) {
    return false;
  }
  const member = await prisma.organisationMember.findFirst({
    where: {
      userId,
      organisationId,
      user: { disabled: false },
      organisationGroupMembers: { some: { group: { organisationId, organisationRole: 'ADMIN' } } },
    },
    select: { id: true },
  });
  if (!member) {
    return false;
  }
  if (namespace === 'organisation') {
    return id === organisationId;
  }
  if (namespace === 'team' && /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647) {
    return Boolean(await prisma.team.findFirst({ where: { organisationId, id: Number(id) }, select: { id: true } }));
  }
  if (namespace !== 'envelope' && namespace !== 'template') {
    return false;
  }
  return Boolean(
    await prisma.envelope.findFirst({
      where: {
        id,
        deletedAt: null,
        userId,
        team: { organisationId },
        type: namespace === 'template' ? 'TEMPLATE' : 'DOCUMENT',
      },
      select: { id: true },
    }),
  );
};

export const checkPermission = async (
  row: FeatureStateRow,
  principal: ProdPrincipal,
  signingSecret: string,
  env: SpiceEnvironment,
) => {
  const denied = (reason: string) => ({ status: 200 as const, body: { allowed: false, reason } });
  const unavailable = { status: 503 as const, body: { allowed: false, reason: 'PROVIDER_UNAVAILABLE' } };
  const parsed = f09CreateSchema.safeParse(row.payload_json);
  if (
    row.tenant_id !== principal.tenantId ||
    row.deleted_at ||
    row.status !== 'ACTIVE' ||
    !progressHistory(row) ||
    !parsed.success
  ) {
    return denied('INACTIVE');
  }
  const { namespace, objectId, relation, subjectType, subjectId, effect, conditions, tuples = [] } = parsed.data;
  const tenantId = principal.tenantId;
  const tuple = { tenantId, namespace, objectId, relation, subjectType, subjectId, effect, conditions, tuples };
  const digest = (row.payload_json as { tupleProofDigest?: unknown }).tupleProofDigest;
  if (digest !== computeTupleProofDigest(tuple, signingSecret)) {
    return denied('INVALID_PROOF');
  }
  if (subjectType !== 'user' || subjectId !== principal.actorId || tuples.length) {
    return denied('UNBOUND_SUBJECT');
  }
  // Client-supplied IP addresses, MFA flags and tuple expansions are never trusted.
  const local = evaluateRebacTupleDecision(tuple);
  if (!local.allowed) {
    return denied(local.reasonCode);
  }
  if (!(await isBound(principal, namespace, objectId))) {
    return denied('UNBOUND_RESOURCE');
  }
  const secret = env.DOCUMENSO_SPICEDB_TOKEN;
  if (!secret || secret.trim().length < 32 || secret === signingSecret) {
    return unavailable;
  }
  try {
    const url = new URL(env.DOCUMENSO_SPICEDB_ORIGIN ?? '');
    if (
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
    ) {
      return unavailable;
    }
    const response = await fetch(new URL('/v1/permissions/check', url), {
      method: 'POST',
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consistency: { fullyConsistent: true },
        resource: spiceObject(tenantId, namespace, objectId),
        permission: relation,
        subject: { object: spiceObject(tenantId, subjectType, subjectId) },
      }),
    });
    if (!response.ok) {
      return unavailable;
    }
    const result = answer.parse(await response.json());
    return {
      status: 200 as const,
      body: {
        allowed: result.permissionship === 'PERMISSIONSHIP_HAS_PERMISSION',
        reason: result.permissionship,
        checkedAt: result.checkedAt.token,
      },
    };
  } catch {
    return unavailable;
  }
};
