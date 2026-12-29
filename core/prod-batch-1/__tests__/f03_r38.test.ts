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
      await expect(client.suggest(input)).rejects.toThrow();
    }
    mode = 'stalled';
    const started = performance.now();
    await expect(client.suggest(input)).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(500);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
