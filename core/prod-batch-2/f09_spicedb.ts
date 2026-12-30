import { prisma } from '@documenso/prisma';
import { createSpiceReader, type SpiceEnvironment } from '../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter';

export {
  createSpiceReader,
  type SpiceEnvironment,
  spiceObject,
  validZedToken,
} from '../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter';

import type { FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import { progressHistory } from '../prod-foundation/progress';
import { computeTupleProofDigest, evaluateRebacTupleDecision, f09CreateSchema } from './f09_rebac_isolation';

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
  read = createSpiceReader(),
  token?: string,
) => {
  const denied = (reason: string) => ({ status: 200 as const, body: { allowed: false, reason } });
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
  const result = await read(
    tuple,
    env,
    signingSecret,
    JSON.stringify([row.id, row.version, row.audit_checksum]),
    token,
  );
  // A remote response can arrive after local access was withdrawn. The policy
  // version alone does not cover user, membership or resource changes.
  if (result.body.allowed && !(await isBound(principal, namespace, objectId))) {
    return denied('UNBOUND_RESOURCE');
  }
  return result;
};
