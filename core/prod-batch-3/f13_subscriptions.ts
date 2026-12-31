import { z } from 'zod';
import { type CloudEventEnvelope, canonicalJson, hmacSha256Hex } from '../prod-batch-1/shared_primitives';

const route = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    tenantId: z.string().min(1).max(128),
    workflowId: z.string().min(1).max(128),
    targetWebhookUrl: z.string().url().max(2048),
  })
  .strict();
export type Subscription = z.infer<typeof route>;
export type QueueConfig = { routes: Subscription[]; key: string };
export type QueuedEvent = { subscriptionId: string; envelope: CloudEventEnvelope; seal: string };

export const queueConfig = (env: Record<string, string | undefined>): QueueConfig | undefined => {
  if (env.DOCUMENSO_CLOUDEVENT_DELIVERY !== 'enabled') {
    return;
  }
  const key = env.DOCUMENSO_CLOUDEVENT_QUEUE_SECRET;
  if (!key || key.trim().length < 32 || key === env.DOCUMENSO_PROD_SIGNING_SECRET) {
    return;
  }
  try {
    const routes = z
      .array(route)
      .min(1)
      .max(100)
      .parse(JSON.parse(env.DOCUMENSO_CLOUDEVENT_ROUTES ?? ''));
    if (
      new Set(routes.map((r) => r.id)).size !== routes.length ||
      new Set(routes.map((r) => canonicalJson([r.tenantId, r.workflowId, r.targetWebhookUrl]))).size !== routes.length
    ) {
      return;
    }
    return { routes, key };
  } catch {
    return;
  }
};
export const sealDelivery = (
  key: string,
  subscription: Subscription,
  envelope: CloudEventEnvelope,
  maxAttempts: number,
) => hmacSha256Hex(canonicalJson({ purpose: 'documenso-outbox-v1', subscription, envelope, maxAttempts }), key);
