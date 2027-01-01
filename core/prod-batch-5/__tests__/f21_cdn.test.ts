import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { benchmarkKey } from '../f21_cache';
import { edgeInvalidator } from '../f21_cdn';

it('sends only opaque tags to the configured purge service and surfaces provider failures', async () => {
  const token = randomBytes(32).toString('hex');
  const key = benchmarkKey('tenant', 'report');
  const payloads: string[] = [];
  const host = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
    }
    payloads.push(body);
    res.writeHead(req.headers.authorization === 'Bearer ' + token && payloads.length === 1 ? 204 : 503).end();
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  try {
    const addr = host.address();
    if (!addr || typeof addr === 'string') {
      throw Error();
    }
    expect(edgeInvalidator({})).toBeUndefined();
    expect(() =>
      edgeInvalidator({ DOCUMENSO_EDGE_PURGE_URL: 'http://example.org', DOCUMENSO_EDGE_PURGE_TOKEN: token }),
    ).toThrow();
    const edge = edgeInvalidator({
      DOCUMENSO_EDGE_PURGE_URL: 'http://127.0.0.1:' + addr.port,
      DOCUMENSO_EDGE_PURGE_TOKEN: token,
    });
    await edge?.invalidate(key);
    expect(JSON.parse(payloads[0])).toEqual({ tags: [key] });
    expect(payloads[0]).not.toMatch(/tenant|report/);
    await expect(edge?.invalidate(key)).rejects.toThrow('Purge failed');
  } finally {
    host.close();
  }
});
