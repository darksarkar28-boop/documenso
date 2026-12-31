import { createHmac, randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';

export type PolicyChange = {
  tenantId: string;
  recordId: string;
  version: number;
  status: string;
  deleted: boolean;
  checksum: string;
};
export interface R22Receiver {
  deliver(id: string, change: PolicyChange): Promise<void>;
}

export function policyReceiver(endpoint: string, key: string): R22Receiver {
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
    key.trim().length < 32
  ) {
    throw new Error('Invalid R22 receiver configuration');
  }
  return {
    async deliver(id, data) {
      const body = JSON.stringify({
        specversion: '1.0',
        source: 'urn:documenso:r33:f09',
        id,
        type: 'com.signet.r33.r22_authzed_rebac_tenant_isolation.v1',
        data,
      });
      const timestamp = String(Date.now());
      const signature = createHmac('sha256', key)
        .update(timestamp + '.' + body)
        .digest('hex');
      const res = await fetch(url, {
        method: 'POST',
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(2500),
        headers: {
          'content-type': 'application/cloudevents+json',
          'idempotency-key': id,
          'x-r33-timestamp': timestamp,
          'x-r33-signature': signature,
        },
      });
      await res.body?.cancel();
      if (!res.ok) {
        throw new Error('Policy delivery was rejected');
      }
    },
  };
}

// Claim one immutable event, release the lock before network I/O and
// fence acknowledgements with a unique lease. Later versions cannot overtake it.
export async function replayPolicyChanges(receiver: R22Receiver, limit = 50, tenant: string | null = null) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new RangeError('Invalid delivery limit');
  }
  const stats = { sent: 0, retried: 0 };
  for (let i = 0; i < limit; i++) {
    const lease = randomUUID();
    const [event] = await prisma.$queryRaw<{ seq: bigint; body: PolicyChange }[]>`
  UPDATE documenso_f09_outbox AS o
  SET lease=${lease}::uuid, attempts=o.attempts+1, due_at=now()+interval '30 seconds'
  WHERE o.seq=(SELECT x.seq FROM documenso_f09_outbox x WHERE x.delivered_at IS NULL AND x.due_at<=now()
   AND (${tenant}::text IS NULL OR x.tenant_id=${tenant})
   AND NOT EXISTS (SELECT 1 FROM documenso_f09_outbox p WHERE p.tenant_id=x.tenant_id AND p.record_id=x.record_id AND p.seq<x.seq AND p.delivered_at IS NULL)
   ORDER BY x.due_at,x.seq LIMIT 1 FOR UPDATE OF x SKIP LOCKED)
   RETURNING o.seq,o.body`;
    if (!event) {
      break;
    }
    try {
      await receiver.deliver('r33-f09-' + event.seq, event.body);
    } catch {
      stats.retried++;
      await prisma.$executeRaw`UPDATE documenso_f09_outbox SET lease=NULL,due_at=now()+interval '1 second'*least(3600,power(2,least(attempts,12))) WHERE seq=${event.seq} AND lease=${lease}::uuid`;
      continue;
    }
    stats.sent +=
      await prisma.$executeRaw`UPDATE documenso_f09_outbox SET delivered_at=now(),lease=NULL WHERE seq=${event.seq} AND lease=${lease}::uuid`;
  }
  return stats;
}
