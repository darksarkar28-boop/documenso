import { randomUUID } from 'node:crypto';
import { prisma } from '@documenso/prisma';

type Environment = Record<string, string | undefined>;
type Span = Record<string, unknown>;
export const collector = (env: Environment) => {
  if (env.DOCUMENSO_DISABLE_TELEMETRY === 'true' || env.DOCUMENSO_DISABLE_TELEMETRY === '1') {
    return;
  }
  try {
    const url = new URL(env.DOCUMENSO_STUDIO_OTLP_ORIGIN ?? '');
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      return;
    }
    if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
      return new URL('/v1/traces', url);
    }
  } catch {
    return;
  }
};

export async function sendSpans(endpoint: URL, spans: Span[]) {
  let success = false;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'documenso-studio' } }] },
            scopeSpans: [{ scope: { name: 'documenso.f11' }, spans: spans }],
          },
        ],
      }),
    });
    if (response.status === 200) {
      const result: unknown = await response.json();
      success = Boolean(
        result &&
          typeof result === 'object' &&
          (!('partialSuccess' in result) ||
            Number((result.partialSuccess as { rejectedSpans?: unknown })?.rejectedSpans ?? 0) === 0),
      );
    } else {
      await response.body?.cancel();
    }
  } catch {
    success = false;
  }

  return success;
}

export async function retainPriority(items: { tenantRef: string; span: Span }[]) {
  if (!items.length) {
    return;
  }
  await prisma.$executeRaw`
    INSERT INTO documenso_f11_priority_spans(trace_id,tenant_ref,span)
      SELECT span->>'traceId',"tenantRef",span FROM jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
      AS incoming("tenantRef" text,span jsonb)
      ON CONFLICT (trace_id) DO NOTHING`;
}

// Crash recovery is at least once. Preserve span and trace IDs for duplicate
// detection. The exporter never holds a database lock over network I/O.
export async function replayPriority(env: Environment, tenantRef: string | null = null) {
  const endpoint = collector(env);
  if (!endpoint) {
    throw new Error('A valid enabled collector is required');
  }
  const lease = randomUUID();
  const batch = await prisma.$queryRaw<{ span: Span }[]>`
    WITH pending AS (
      SELECT trace_id FROM documenso_f11_priority_spans
      WHERE due_at<=now() AND (${tenantRef}::text IS NULL OR tenant_ref=${tenantRef})
      ORDER BY due_at,trace_id LIMIT 32 FOR UPDATE SKIP LOCKED
    )
    UPDATE documenso_f11_priority_spans AS target
    SET lease=${lease}::uuid,due_at=now()+interval '30 seconds',attempts=attempts+1
    FROM pending WHERE target.trace_id=pending.trace_id RETURNING target.span`;
  if (!batch.length) {
    return 0;
  }
  if (
    !(await sendSpans(
      endpoint,
      batch.map((row) => row.span),
    ))
  ) {
    await prisma.$executeRaw`UPDATE documenso_f11_priority_spans SET lease=NULL,
      due_at=now()+interval '1 second'*least(3600,power(2,least(12,attempts)))
      WHERE lease=${lease}::uuid`;
    throw new Error('Collector did not confirm the full priority batch');
  }
  return prisma.$executeRaw`DELETE FROM documenso_f11_priority_spans WHERE lease=${lease}::uuid`;
}
