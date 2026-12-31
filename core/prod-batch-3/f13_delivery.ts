import { randomInt } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import type { FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import { appendAuditTransition, computePayloadHash, createCloudEvent } from '../prod-batch-1/shared_primitives';
import { isFeatureEnabled } from '../prod-foundation/feature-access';
import { progressHistory } from '../prod-foundation/progress';
import { F13_EVENT_TYPE, F13_FEATURE_CODE, type F13PayloadState, isAllowedWebhook } from './f13_cloudevents_bridge';
import { postApproved, signMessage } from './f13_https';
import { queueConfig, sealDelivery } from './f13_subscriptions';
import { type Batch3PrismaClientLike, createBatch3PrismaRepositories } from './prisma_repositories';

const repository = createBatch3PrismaRepositories(prisma as unknown as Batch3PrismaClientLike).f13;
const transition = async (row: FeatureStateRow, status: string, count: number, delay: number, code?: number) => {
  const previous = row.payload_json as F13PayloadState;
  const nextAttemptAt = Date.now() + delay;
  const change = { status, attemptCount: count, nextAttemptAt, lastHttpStatus: code };
  const auditChain = appendAuditTransition(previous.auditChain, {
    actorId: 'system:cloudevents',
    fromStatus: row.status,
    toStatus: status,
    payloadHash: computePayloadHash(change),
  });
  const auditChecksum = auditChain[auditChain.length - 1].auditChecksum;
  const latestEvent = createCloudEvent({
    type: F13_EVENT_TYPE,
    source: '/api/v2/documenso/cloudevents-bridge',
    subject: row.id,
    data: { ...change, tenantId: row.tenant_id, version: row.version + 1, auditChecksum },
  });
  const result = await repository.updateWithOptimisticLock({
    tenantId: row.tenant_id,
    id: row.id,
    expectedVersion: row.version,
    status,
    auditChecksum,
    payloadJson: { ...previous, attemptCount: count, nextAttemptAt, lastHttpStatus: code, auditChain, latestEvent },
  });
  return result.ok ? result.record : null;
};

type Environment = Record<string, string | undefined>;

// Each tick claims at most one event per subscription. No open transaction
// spans network IO. A crashed worker leaves a versioned, expiring lease.
export const dispatchNext = async (
  env: Environment,
  subscriptionId: string,
  send: typeof postApproved = postApproved,
) => {
  const queue = queueConfig(env);
  const route = queue?.routes.find((r) => r.id === subscriptionId);
  if (
    !queue ||
    !route ||
    !isFeatureEnabled(env, F13_FEATURE_CODE, route.tenantId) ||
    !isAllowedWebhook(
      route.targetWebhookUrl,
      (env.DOCUMENSO_WEBHOOK_ORIGINS ?? '').split(',').map((x) => x.trim()),
    )
  ) {
    return 'DISABLED';
  }
  const key = env[`DOCUMENSO_CLOUDEVENT_KEY_${route.id}`];
  if (!key || key.trim().length < 32 || key === queue.key || key === env.DOCUMENSO_PROD_SIGNING_SECRET) {
    return 'DISABLED';
  }
  const [row] = await prisma.$queryRaw<FeatureStateRow[]>`
    SELECT * FROM documenso_cloudevents_outbox_f13
    WHERE tenant_id=${route.tenantId} AND deleted_at IS NULL AND quarantined_at IS NULL AND status IN ('ENQUEUED','DISPATCHED')
      AND payload_json->'delivery'->>'subscriptionId'=${route.id}
      AND (payload_json->'nextAttemptAt') <= to_jsonb(${Date.now()}::bigint)
    ORDER BY created_at,id LIMIT 1`;
  if (!row) {
    return 'IDLE';
  }
  const payload = row.payload_json as F13PayloadState;
  const { delivery, maxAttempts, attemptCount } = payload;
  if (!progressHistory(row)) {
    // Never append to invalid history. Keep the complete evidence for recovery.
    // A concurrent claim, quarantine or repair must win over this stale read.
    const changed = await prisma.$executeRaw`
      UPDATE documenso_cloudevents_outbox_f13 SET quarantined_at=CURRENT_TIMESTAMP
      WHERE id=${row.id} AND tenant_id=${route.tenantId} AND version=${row.version}
        AND deleted_at IS NULL AND quarantined_at IS NULL AND status=${row.status}
        AND audit_checksum=${row.audit_checksum} AND payload_json=${JSON.stringify(payload)}::jsonb`;
    return changed === 1 ? 'CORRUPT' : 'STALE';
  }
  if (
    !delivery ||
    route.targetWebhookUrl !== payload.targetWebhookUrl ||
    route.workflowId !== payload.workflowId ||
    delivery.envelope?.data?.tenantId !== row.tenant_id ||
    delivery.envelope.type !== F13_EVENT_TYPE ||
    delivery.seal !== sealDelivery(queue.key, route, delivery.envelope, maxAttempts) ||
    !Number.isInteger(attemptCount) ||
    attemptCount < 0 ||
    attemptCount >= maxAttempts
  ) {
    return (await transition(row, 'DEAD_LETTERED', attemptCount, 0))?.status ?? 'STALE';
  }
  const attempt = attemptCount + 1;
  const lease = await transition(row, 'DISPATCHED', attempt, 30000);
  if (!lease) {
    return 'STALE';
  }
  const latest = await repository.findByIdForTenant(route.tenantId, row.id);
  if (!latest || latest.version !== lease.version || latest.status !== 'DISPATCHED') {
    return 'STALE';
  }
  let code: number;
  try {
    code = await send(new URL(route.targetWebhookUrl), signMessage(delivery.envelope, key));
  } catch {
    code = 0;
  }
  const retryable = code === 0 || code === 408 || code === 429 || code >= 500;
  const retry = retryable && attempt < maxAttempts;
  const status = code >= 200 && code < 300 ? 'ACKNOWLEDGED' : retry ? 'ENQUEUED' : 'DEAD_LETTERED';
  const backoff = retry ? Math.min(900000, 5000 * 2 ** (attempt - 1)) + randomInt(1000) : 0;
  return (await transition(lease, status, attempt, backoff, code || undefined))?.status ?? 'STALE';
};
