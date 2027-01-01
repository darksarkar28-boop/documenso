import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { AtomicFeatureInsert, FeatureStateRow } from '../prod-batch-1/prisma_repositories';

// Both writes live in the same statement. A conflicting key produces no
// accepted row, so a replay cannot create another usage entry. Any ledger
// failure rolls the outbox insert back with it.
export const insertDelivery =
  (db: Pick<PrismaClient, '$queryRaw'>): AtomicFeatureInsert =>
  async (input) => {
    const id = `r33-f13_${randomUUID()}`;
    const ledgerId = `ldg_${randomUUID()}`;
    const rows = await db.$queryRaw<FeatureStateRow[]>`
   WITH accepted AS (
     INSERT INTO documenso_cloudevents_outbox_f13
       (id,tenant_id,idempotency_key,status,version,request_hash,payload_json,audit_checksum,updated_at)
     VALUES
       (${id},${input.tenantId},${input.idempotencyKey},${input.status},1,${input.requestHash},
        ${JSON.stringify(input.payloadJson)}::jsonb,${input.auditChecksum},CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
     ON CONFLICT (tenant_id,idempotency_key) DO NOTHING
     RETURNING *
   ), billed AS (
     INSERT INTO documenso_prod_usage_ledger
       (id,tenant_id,feature_code,resource_id,actor_id,units_consumed,idempotency_key)
     SELECT ${ledgerId},tenant_id,'R33-F13',id,${input.actorId},${input.unitsConsumed ?? 1}::integer,idempotency_key
       FROM accepted
     RETURNING resource_id
   )
   SELECT accepted.* FROM accepted JOIN billed ON billed.resource_id=accepted.id
 `;
    return rows[0] ?? null;
  };
