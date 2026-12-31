import { z } from 'zod';
import { F13_EVENT_TYPE, f13CreateSchema } from './f13_cloudevents_bridge';
import { verifyMessage } from './f13_https';
import type { Subscription } from './f13_subscriptions';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const delivery = z
  .object({
    specversion: z.literal('1.0'),
    id: z.string().regex(/^evt_[0-9a-f-]{36}$/),
    time: z.string().datetime(),
    datacontenttype: z.literal('application/json'),
    source: z.literal('/api/v2/documenso/cloudevents-bridge'),
    type: z.literal(F13_EVENT_TYPE),
    subject: z.string().min(1).max(128),
    data: f13CreateSchema
      .omit({ queueDelivery: true, maxAttempts: true })
      .extend({
        actorId: z.string().min(1),
        tenantId: z.string().min(1).max(128),
        cursorSequence: z.number().int().nonnegative(),
        auditChecksum: digest,
        partitionCursorHash: digest,
        deliverySignatureHex: digest,
      })
      .strict(),
  })
  .strict();

export type WorkflowDelivery = z.infer<typeof delivery>;
export interface WorkflowInbox {
  // Atomically record (source,id,rawBody) and enqueue the workflow.
  // Only a byte-identical redelivery may return duplicate.
  commit(event: WorkflowDelivery, rawBody: string): Promise<'accepted' | 'duplicate' | 'conflict'>;
}
export type ReceiverRoute = Subscription & { key: string; previous?: { key: string; validUntil: number } };

const maxBody = 1024 * 1024;
async function readBody(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) {
    return '';
  }
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBody) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } finally {
    reader.releaseLock();
  }
}

// Route and keys come from receiver configuration, never from submitted event data.
export async function receiveR03(req: Request, route: ReceiverRoute, inbox: WorkflowInbox): Promise<number> {
  if (req.method !== 'POST') {
    return 405;
  }
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/cloudevents+json') {
    return 415;
  }
  const eventId = req.headers.get('idempotency-key') ?? '';
  const timestamp = req.headers.get('x-documenso-timestamp') ?? '';
  const signature = req.headers.get('x-documenso-signature') ?? '';
  if (!/^v1=[0-9a-f]{64}$/.test(signature) || !/^evt_[0-9a-f-]{36}$/.test(eventId) || !/^\d{10}$/.test(timestamp)) {
    return 401;
  }
  let body: string | undefined;
  try {
    body = await readBody(req);
  } catch {
    return 400;
  }
  if (body === undefined) {
    return 413;
  }
  const message = { eventId, timestamp, signature: signature.slice(3), body };
  if (
    !verifyMessage(message, route.key) &&
    !(route.previous && route.previous.validUntil > Date.now() && verifyMessage(message, route.previous.key))
  ) {
    return 401;
  }
  const parsed = delivery.safeParse(JSON.parse(body));
  if (!parsed.success) {
    return 422;
  }
  const event = parsed.data;
  if (
    event.subject !== route.workflowId ||
    event.data.workflowId !== route.workflowId ||
    event.data.tenantId !== route.tenantId ||
    event.data.targetWebhookUrl !== route.targetWebhookUrl
  ) {
    return 403;
  }
  try {
    const result = await inbox.commit(event, body);
    return result === 'conflict' ? 409 : result === 'accepted' || result === 'duplicate' ? 204 : 503;
  } catch {
    return 503;
  }
}
