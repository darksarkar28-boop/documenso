import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { prisma } from '@documenso/prisma';
import { isFeatureEnabled } from '../prod-foundation/feature-access';

type Completion = { event_id: string; tenant_id: string; session_id: string; document_id: string; created_at: Date };
type Environment = Record<string, string | undefined>;
const mac = (key: string, timestamp: string, body: string) =>
  createHmac('sha256', key)
    .update(timestamp + '.' + body)
    .digest();

export function verifyCompletion(body: string, timestamp: string, signature: string, key: string, now = Date.now()) {
  return (
    key.trim().length >= 32 &&
    /^\d{13}$/.test(timestamp) &&
    Math.abs(now - Number(timestamp)) <= 300000 &&
    /^[0-9a-f]{64}$/.test(signature) &&
    timingSafeEqual(mac(key, timestamp, body), Buffer.from(signature, 'hex'))
  );
}

// One tenant per worker. Signing keys and destinations never come from session
// requests. A lost acknowledgment is retried with the same CloudEvent ID.
export async function deliverCompletion(env: Environment) {
  const tenant = env.DOCUMENSO_EMBED_CALLBACK_TENANT;
  const key = env.DOCUMENSO_EMBED_CALLBACK_SECRET;
  const target = new URL(env.DOCUMENSO_EMBED_CALLBACK_URL ?? '');
  if (
    !tenant ||
    !isFeatureEnabled(env, 'R33-F04', tenant) ||
    !key ||
    key.trim().length < 32 ||
    key === env.DOCUMENSO_PROD_SIGNING_SECRET ||
    key === env.DOCUMENSO_EMBED_SIGNING_KEY ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    !(
      target.protocol === 'https:' ||
      (target.protocol === 'http:' && target.hostname === '127.0.0.1' && env.CI === 'true')
    )
  ) {
    throw new Error('Invalid embedded callback settings');
  }
  const lease = randomUUID();
  const [event] = await prisma.$queryRaw<Completion[]>`
    UPDATE documenso_f04_completion SET lease=${lease}::uuid,due_at=now()+interval '30 seconds',attempts=attempts+1
      WHERE event_id=(SELECT event_id FROM documenso_f04_completion WHERE tenant_id=${tenant}
        AND delivered_at IS NULL AND due_at<=now() ORDER BY due_at,event_id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING event_id,tenant_id,session_id,document_id,created_at`;
  if (!event) {
    return 'IDLE';
  }
  const body = JSON.stringify({
    specversion: '1.0',
    type: 'com.signet.r33.embedded_white_label_signing_sdk.v1',
    source: 'urn:documenso:r33:f04',
    id: event.event_id,
    time: event.created_at.toISOString(),
    subject: event.session_id,
    data: { tenantId: event.tenant_id, documentId: event.document_id, status: 'COMPLETED' },
  });
  const timestamp = String(Date.now());
  let ok = false;
  try {
    const response = await fetch(target, {
      method: 'POST',
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      headers: {
        'content-type': 'application/cloudevents+json',
        'idempotency-key': event.event_id,
        'x-r33-timestamp': timestamp,
        'x-r33-signature': mac(key, timestamp, body).toString('hex'),
      },
    });
    ok = response.ok;
    await response.body?.cancel();
  } catch {
    ok = false;
  }
  if (ok) {
    const count = await prisma.$executeRaw`UPDATE documenso_f04_completion
      SET lease=NULL,delivered_at=now() WHERE event_id=${event.event_id}::uuid AND lease=${lease}::uuid`;
    return count === 1 ? 'DELIVERED' : 'STALE';
  }
  const count = await prisma.$executeRaw`UPDATE documenso_f04_completion
    SET lease=NULL,due_at=now()+interval '1 second' * least(3600,power(2,least(attempts,12)))
    WHERE event_id=${event.event_id}::uuid AND lease=${lease}::uuid`;
  return count === 1 ? 'RETRY' : 'STALE';
}
