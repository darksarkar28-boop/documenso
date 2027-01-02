export interface EdgeInvalidator {
  invalidate(key: string): Promise<void>;
}
export function edgeInvalidator(env: Record<string, string | undefined>): EdgeInvalidator | undefined {
  const endpoint = env.DOCUMENSO_EDGE_PURGE_URL,
    key = env.DOCUMENSO_EDGE_PURGE_TOKEN;
  if (!endpoint && !key) {
    return;
  }
  if (
    !endpoint ||
    !key ||
    key.trim().length < 32 ||
    [env.DOCUMENSO_BENCHMARK_CACHE_KEY, env.DOCUMENSO_PROD_SIGNING_SECRET, env.NEXTAUTH_SECRET].includes(key)
  ) {
    throw Error('Invalid edge purge credentials');
  }
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  ) {
    throw Error('Purge requires HTTPS');
  }
  return {
    async invalidate(tag) {
      const result = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify({ tags: [tag] }),
      });
      await result.body?.cancel();
      if (!result.ok) {
        throw Error('Purge failed');
      }
    },
  };
}
