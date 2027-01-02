import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { proposeAutoFieldsFromOcrTokens } from '../f03_auto_fields';
import { r38Provider } from '../f03_r38';

it('restricts hybrid suggestions to authenticated, correlated, bounded token indices', async () => {
  const key = randomBytes(32).toString('hex');
  const input = {
    actorId: '42',
    tenantId: 'tenant',
    documentId: 'draft',
    idempotencyKey: 'request-key',
    tokens: [{ page: 1, text: 'Please endorse', x: 0.1, y: 0.3, width: 0.2, height: 0.1 }],
  };
  expect(r38Provider({})).toBeUndefined();
  expect(() => r38Provider({ DOCUMENSO_R38_ENDPOINT: 'http://example.org', DOCUMENSO_R38_TOKEN: key })).toThrow();
  expect(() =>
    r38Provider({
      DOCUMENSO_R38_ENDPOINT: 'https://example.org',
      DOCUMENSO_R38_TOKEN: key,
      DOCUMENSO_PROD_SIGNING_SECRET: key,
    }),
  ).toThrow();
  let mode = 'ok';
  const ids: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    const request = JSON.parse(body);
    ids.push(request.requestId);
    if (
      req.headers.authorization !== 'Bearer ' + key ||
      request.tokens[0].text !== input.tokens[0].text ||
      request.requestId !== req.headers['idempotency-key']
    ) {
      res.writeHead(401).end();
      return;
    }
    const item = { fieldType: 'SIGNATURE', index: mode === 'unknown' ? 1 : 0, confidence: mode === 'range' ? 2 : 0.97 };
    res.writeHead(mode === 'error' ? 503 : 200, { 'content-type': 'application/json' });
    if (mode === 'stalled') {
      res.write('{');
      return;
    }
    res.end(
      mode === 'large'
        ? ' '.repeat(65537)
        : JSON.stringify({
            version: 1,
            requestId: mode === 'cross' ? 'wrong' : request.requestId,
            suggestions: mode === 'duplicate' ? [item, item] : [item],
          }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw Error();
    }
    const client = r38Provider({
      DOCUMENSO_R38_ENDPOINT: 'http://127.0.0.1:' + address.port,
      DOCUMENSO_R38_TOKEN: key,
    });
    if (!client) {
      throw Error();
    }
    const hints = await client.suggest(input);
    expect(proposeAutoFieldsFromOcrTokens(input.tokens)).toHaveLength(0);
    expect(proposeAutoFieldsFromOcrTokens(input.tokens, { hints })).toMatchObject([
      { fieldType: 'SIGNATURE', page: 1, confidence: 0.97 },
    ]);
    expect(proposeAutoFieldsFromOcrTokens(input.tokens, { hints, minConfidence: 0.99 })).toHaveLength(0);
    await client.suggest({ ...input, tenantId: 'other' });
    expect(ids[0]).not.toBe(ids[1]);
    for (mode of ['unknown', 'duplicate', 'range', 'error', 'large', 'cross']) {
      await expect(client.suggest({ ...input, tenantId: 'reject-' + mode })).rejects.toThrow();
    }
    const requests = ids.length;
    mode = 'stalled';
    const started = performance.now();
    await expect(client.suggest(input)).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(500);
    expect(ids).toHaveLength(requests + 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('retries transient R38 failures once per attempt with the same identity and isolates circuit recovery', async () => {
  let clock = 1000;
  let probes = 0;
  let healthy = false;
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/healthz') {
      probes++;
      res.writeHead(healthy && !req.headers.authorization ? 204 : 503).end();
      return;
    }
    let body = '';
    for await (const part of req) {
      body += part;
    }
    const { tenantId, requestId } = JSON.parse(body);
    calls.push(requestId);
    if (tenantId === 'a' && calls.length < 4) {
      res.writeHead(calls.length === 1 ? 429 : 503).end();
      return;
    }
    if (tenantId === 'a' && !healthy && calls.length > 4) {
      res.writeHead(429, { 'Retry-After': '30' }).end();
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 1, requestId, suggestions: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No server');
    }
    const provider = r38Provider(
      {
        DOCUMENSO_R38_ENDPOINT: `http://127.0.0.1:${address.port}/assist`,
        DOCUMENSO_R38_TOKEN: randomBytes(32).toString('hex'),
      },
      () => clock,
    );
    if (!provider) {
      throw new Error('No provider');
    }
    const ask = (tenantId = 'a') =>
      provider.suggest({ tenantId, actorId: '1', documentId: 'draft', idempotencyKey: 'retry-test', tokens: [] });
    await expect(ask()).resolves.toEqual([]);
    expect(calls).toHaveLength(4);
    expect(new Set(calls).size).toBe(1);
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(ask()).rejects.toThrow('unavailable');
    }
    await expect(ask()).rejects.toThrow('circuit open');
    expect(calls).toHaveLength(9);
    await expect(ask('b')).resolves.toEqual([]);
    clock += 15000;
    await expect(ask()).rejects.toThrow('circuit open');
    expect(probes).toBe(1);
    healthy = true;
    clock += 15000;
    await expect(ask()).resolves.toEqual([]);
    await expect(ask()).resolves.toEqual([]);
    expect(probes).toBe(2);
    expect(calls).toHaveLength(12);

    // A failure outside the window expires. An intervening success
    // inside the window must not clear any of the four newer failures.
    healthy = false;
    await expect(ask()).rejects.toThrow('unavailable');
    clock += 30000;
    for (let i = 0; i < 4; i++) {
      await expect(ask()).rejects.toThrow('unavailable');
    }
    healthy = true;
    await expect(ask()).resolves.toEqual([]);
    healthy = false;
    await expect(ask()).rejects.toThrow('unavailable');
    await expect(ask()).rejects.toThrow('circuit open');
    expect(calls).toHaveLength(19);
    healthy = true;
    clock += 15000;
    const recovering = ask();
    await expect(ask()).rejects.toThrow('circuit open');
    await expect(recovering).resolves.toEqual([]);
    expect(probes).toBe(3);
    expect(calls).toHaveLength(20);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
