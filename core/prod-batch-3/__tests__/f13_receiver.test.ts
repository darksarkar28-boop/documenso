import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { buildSignedOutboxEnvelope } from '../f13_cloudevents_bridge';
import { signMessage } from '../f13_https';
import { receiveR03, type WorkflowInbox } from '../f13_receiver';

const secret = () => randomBytes(32).toString('hex');
const route = {
  id: 'r03',
  tenantId: randomUUID(),
  workflowId: 'payments',
  targetWebhookUrl: 'https://receiver.example/accepted',
  key: secret(),
};
const event = buildSignedOutboxEnvelope({
  ...route,
  actorId: '17',
  sourceEventType: 'paid',
  deliveryGuarantee: 'EXACTLY_ONCE_IDEMPOTENT',
  partitionKey: 'one',
  cursorSequence: 0,
  eventPayload: { amount: 20 },
  auditChecksum: secret(),
  signingSecret: secret(),
}).envelope;
const signed = signMessage(event, route.key);
const post = (message = signed, type = 'application/cloudevents+json') =>
  new Request(route.targetWebhookUrl, {
    method: 'POST',
    headers: {
      'content-type': type,
      'idempotency-key': message.eventId,
      'x-documenso-timestamp': message.timestamp,
      'x-documenso-signature': `v1=${message.signature}`,
    },
    body: message.body,
  });
it('acks committed deliveries and exact duplicates, rejects id collisions and retries an unavailable inbox', async () => {
  const seen = new Map<string, string>();
  const inbox: WorkflowInbox = {
    async commit(item, body) {
      if (seen.has(item.id)) {
        return seen.get(item.id) === body ? 'duplicate' : 'conflict';
      }
      seen.set(item.id, body);
      return 'accepted';
    },
  };
  expect(
    await receiveR03(post(), route, {
      async commit() {
        throw new Error('offline');
      },
    }),
  ).toBe(503);
  expect(await receiveR03(post(), route, inbox)).toBe(204);
  expect(await receiveR03(post(), route, inbox)).toBe(204);
  expect(
    await receiveR03(
      post(signMessage({ ...event, data: { ...event.data, eventPayload: { amount: 30 } } }, route.key)),
      route,
      inbox,
    ),
  ).toBe(409);
  expect(seen.size).toBe(1);
  expect(seen.get(event.id)).toBe(signed.body);
});
it('checks raw bytes, content type, bounded payload, expiry, route and tenant before dispatch', async () => {
  let commits = 0;
  const inbox: WorkflowInbox = {
    async commit() {
      commits++;
      return 'accepted';
    },
  };
  const receive = (r: Request) => receiveR03(r, route, inbox);
  expect(await receive(new Request(route.targetWebhookUrl))).toBe(405);
  expect(await receive(post(signed, 'text/plain'))).toBe(415);
  expect(await receive(post({ ...signed, body: 'x'.repeat(1024 * 1024 + 1) }))).toBe(413);
  expect(await receive(post({ ...signed, body: `${signed.body} ` }))).toBe(401);
  expect(await receive(post({ ...signed, timestamp: '1000000000' }))).toBe(401);
  expect(await receive(post({ ...signed, eventId: `evt_${randomUUID()}` }))).toBe(401);
  expect(await receive(post(signMessage({ ...event, type: 'other' }, route.key)))).toBe(422);
  for (const override of [
    { tenantId: randomUUID() },
    { workflowId: 'another' },
    { targetWebhookUrl: 'https://receiver.example/different' },
  ]) {
    expect(await receiveR03(post(), { ...route, ...override }, inbox)).toBe(403);
  }
  const rotated = { ...route, key: secret(), previous: { key: route.key, validUntil: Date.now() - 1 } };
  expect(await receiveR03(post(), rotated, inbox)).toBe(401);
  expect(commits).toBe(0);
  rotated.previous.validUntil = Date.now() + 30000;
  expect(await receiveR03(post(), rotated, inbox)).toBe(204);
  expect(commits).toBe(1);
});
