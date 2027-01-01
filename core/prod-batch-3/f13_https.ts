import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { type CloudEventEnvelope, canonicalJson, hmacSha256Hex } from '../prod-batch-1/shared_primitives';

const reserved = new BlockList();
for (const entry of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [address, bits] = entry.split('/');
  reserved.addSubnet(address, Number(bits));
}
export const selectPublicAddress = (answers: string[]) => {
  if (!answers.length || answers.some((address) => !isIPv4(address) || reserved.check(address))) {
    throw new Error('Destination denied');
  }
  return answers[0];
};

type Message = { body: string; eventId: string; timestamp: string; signature: string };
export const signMessage = (event: CloudEventEnvelope, key: string): Message => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = canonicalJson(event);
  return { body, eventId: event.id, timestamp, signature: hmacSha256Hex(`v1.${timestamp}.${event.id}.${body}`, key) };
};

export const verifyMessage = (message: Message, key: string) => {
  const { body, eventId, timestamp, signature } = message;
  if (
    key.trim().length < 32 ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    !/^[0-9a-f]{64}$/.test(signature)
  ) {
    return false;
  }
  const expected = hmacSha256Hex(`v1.${timestamp}.${eventId}.${body}`, key);
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) {
    return false;
  }
  try {
    return JSON.parse(body)?.id === eventId;
  } catch {
    return false;
  }
};

// Connect to exactly one address. Keep the hostname for TLS verification and
// virtual hosting. Do not follow redirects, pool sockets or retain response data.
export const postResolved = (url: URL, address: string, message: Message, ca?: Buffer) =>
  new Promise<number>((resolve, reject) => {
    const req = request(
      {
        hostname: address,
        port: Number(url.port || 443),
        servername: url.hostname,
        family: 4,
        method: 'POST',
        path: url.pathname,
        agent: false,
        signal: AbortSignal.timeout(5000),
        rejectUnauthorized: true,
        ca,
        headers: {
          Host: url.host,
          'Content-Type': 'application/cloudevents+json',
          'Content-Length': Buffer.byteLength(message.body),
          'Idempotency-Key': message.eventId,
          'X-Documenso-Timestamp': message.timestamp,
          'X-Documenso-Signature': `v1=${message.signature}`,
        },
      },
      (response) => {
        resolve(response.statusCode ?? 0);
        response.destroy();
      },
    );
    req.once('error', reject);
    req.end(message.body);
  });

export const postApproved = async (url: URL, message: Message) => {
  // Only A records are supported. Never fall back to another address family.
  let timeout: NodeJS.Timeout | undefined;
  try {
    const answers = await Promise.race([
      lookup(url.hostname, { all: true, family: 4, verbatim: true }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('DNS timeout')), 1500);
      }),
    ]);
    const address = selectPublicAddress(answers.map((answer) => answer.address));
    return postResolved(url, address, message);
  } finally {
    clearTimeout(timeout);
  }
};
