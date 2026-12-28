import { prisma } from '@documenso/prisma';
import Redis from 'ioredis';
import postgres from 'postgres';
import { z } from 'zod';
import type { FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import { decryptAes256Gcm, encryptAes256Gcm, sha256Hex } from '../prod-batch-1/shared_primitives';
import { progressHistory } from '../prod-foundation/progress';
import { type EdgeInvalidator, edgeInvalidator } from './f21_cdn';

const encrypted = z.object({
  ivHex: z.string().regex(/^[0-9a-f]{24}$/),
  authTagHex: z.string().regex(/^[0-9a-f]{32}$/),
  ciphertextHex: z
    .string()
    .min(2)
    .max(131072)
    .regex(/^[0-9a-f]+$/),
});
type Header = Omit<FeatureStateRow, 'payload_json'>;
// Optional direct primary connection for narrow prepared version reads.
export function primaryHeaders(connection: string) {
  const url = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash) {
    throw new Error('Expected a direct PostgreSQL URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const sql = postgres(connection, {
    max: 2,
    idle_timeout: 20,
    connect_timeout: 2,
    prepare: true,
    ssl: local ? false : { rejectUnauthorized: true },
    connection: { statement_timeout: 1500 },
  });
  return {
    async read(tenant: string, ids: string[]): Promise<Header[]> {
      return await sql<
        Header[]
      >`SELECT id,tenant_id,idempotency_key,status,version,request_hash,audit_checksum,deleted_at,
       created_at AT TIME ZONE 'UTC' AS created_at, updated_at AT TIME ZONE 'UTC' AS updated_at
     FROM documenso_perf_benchmark_runs_f21
     WHERE tenant_id=${tenant} AND deleted_at IS NULL AND id IN ${sql(ids)}`;
    },
    close: () => sql.end({ timeout: 2 }),
  };
}
type HeaderRequest = {
  id: string;
  resolve: (value: Header | null) => void;
  reject: (error: unknown) => void;
};
type Entry = { digest: string; expires: number; data: string; serialized: string };
export const benchmarkKey = (tenant: string, id: string) => `studio:f21:v1:${sha256Hex(JSON.stringify([tenant, id]))}`;
const identity = (header: Header) =>
  JSON.stringify([
    header.tenant_id,
    header.id,
    header.version,
    header.audit_checksum,
    header.status,
    header.updated_at,
    header.created_at,
    header.request_hash,
    header.idempotency_key,
  ]);

// PostgreSQL still authorizes every record and supplies the current version.
// Only large JSON payloads can come from the short-lived caches.
export class BenchmarkCache {
  private readonly local = new Map<string, Entry>();
  // Store only the immutable, verified representation. Auth and server
  // latency belong to the current request and are never cached.
  private readonly snapshots = new WeakMap<FeatureStateRow, string>();
  verifiedJson(row: FeatureStateRow) {
    return this.snapshots.get(row);
  }
  private readonly pendingHeaders = new Map<string, HeaderRequest[]>();

  // Group same-turn reads per tenant before issuing the authorization query.
  // Only pending requests are shared. Never retain permission results.
  private currentHeader(tenant: string, id: string) {
    return new Promise<Header | null>((resolve, reject) => {
      const request = { id, resolve, reject };
      const batch = this.pendingHeaders.get(tenant);
      if (batch && batch.length < 64) {
        batch.push(request);
        return;
      }
      const requests = [request];
      this.pendingHeaders.set(tenant, requests);
      setImmediate(() => {
        if (this.pendingHeaders.get(tenant) === requests) {
          this.pendingHeaders.delete(tenant);
        }
        void this.loadHeaders(tenant, requests);
      });
    });
  }

  private async loadHeaders(tenant: string, requests: HeaderRequest[]) {
    try {
      const ids = [...new Set(requests.map((item) => item.id))];
      const rows =
        (await this.primary?.read(tenant, ids).catch(() => undefined)) ??
        (await prisma.documensoPerfBenchmarkRunsF21.findMany({
          where: { tenant_id: tenant, id: { in: ids }, deleted_at: null },
          omit: { payload_json: true },
        }));
      const byId = new Map(rows.map((row) => [row.id, row]));
      for (const request of requests) {
        request.resolve(byId.get(request.id) ?? null);
      }
    } catch (error) {
      for (const request of requests) {
        request.reject(error);
      }
    }
  }

  constructor(
    private readonly redis: Redis,
    private readonly secret: string,
    private readonly edge?: EdgeInvalidator,
    private readonly primary?: ReturnType<typeof primaryHeaders>,
  ) {
    if (secret.trim().length < 32) {
      throw new Error('A dedicated cache encryption key is required');
    }
  }

  private remember(key: string, entry: Entry) {
    this.local.delete(key);
    if (this.local.size >= 128) {
      const oldest = this.local.keys().next().value;
      if (oldest) {
        this.local.delete(oldest);
      }
    }
    this.local.set(key, entry);
  }

  async invalidate(tenant: string, id: string) {
    const key = benchmarkKey(tenant, id);
    this.local.delete(key);
    // A failed purge cannot override a version change or tombstone in PostgreSQL.
    await Promise.allSettled([this.redis.del(key), this.edge?.invalidate(key)]);
  }

  async read(tenant: string, id: string, load: () => Promise<FeatureStateRow | null>): Promise<FeatureStateRow | null> {
    const head = await this.currentHeader(tenant, id);
    const key = benchmarkKey(tenant, id);
    if (!head) {
      this.local.delete(key);
      return null;
    }
    if (head.status === 'PURGED') {
      this.local.delete(key);
      return load();
    }
    const digest = identity(head);
    const cached = this.local.get(key);
    if (cached && cached.digest === digest && cached.expires > Date.now()) {
      this.remember(key, cached);
      // Materialize a copy only for object consumers. HTTP can use the original verified bytes.
      const row = {
        ...head,
        get payload_json() {
          return JSON.parse(cached.data);
        },
      };
      this.snapshots.set(row, cached.serialized);
      return row;
    }
    this.local.delete(key);
    const sealed = await this.redis.get(key).catch(() => null);
    if (sealed && sealed.length <= 132000) {
      try {
        const packet = encrypted.parse(JSON.parse(sealed));
        const decoded = JSON.parse(decryptAes256Gcm(packet, this.secret));
        if (decoded.digest === digest && decoded.expires > Date.now()) {
          const row = { ...head, payload_json: decoded.payload };
          if (progressHistory(row)) {
            this.remember(key, {
              digest,
              expires: decoded.expires,
              data: JSON.stringify(decoded.payload),
              serialized: JSON.stringify(row),
            });
            return row;
          }
        }
      } catch {
        // Ignore malformed entries and ciphertext written under a retired key.
      }
    }
    const row = await load();
    if (!row || row.status === 'PURGED' || identity(row) !== digest || !progressHistory(row)) {
      return row;
    }
    const config = z.object({ ttlSeconds: z.number().int().min(5).max(86400) }).safeParse(row.payload_json);
    if (!config.success) {
      return row;
    }
    const ttl = Math.min(config.data.ttlSeconds, 60);
    const expires = Date.now() + ttl * 1000;
    const encoded = JSON.stringify({ digest, expires, payload: row.payload_json });
    if (Buffer.byteLength(encoded) <= 65536) {
      const value = JSON.stringify(encryptAes256Gcm(encoded, this.secret));
      this.remember(key, { digest, expires, data: JSON.stringify(row.payload_json), serialized: JSON.stringify(row) });
      await this.redis.set(key, value, 'EX', ttl).catch(() => undefined);
    }
    return row;
  }
}

export const connectBenchmarkCache = (env: Record<string, string | undefined>) => {
  if (
    !env.DOCUMENSO_PROD_FEATURES?.split(',').some((code) => code.trim() === 'R33-F21') ||
    !env.DOCUMENSO_PROD_TENANTS_R33_F21?.trim()
  ) {
    return undefined;
  }
  const url = env.DOCUMENSO_BENCHMARK_REDIS_URL;
  const key = env.DOCUMENSO_BENCHMARK_CACHE_KEY;
  if (
    !url ||
    !key ||
    key.trim().length < 32 ||
    key === env.DOCUMENSO_PROD_SIGNING_SECRET ||
    key === env.NEXTAUTH_SECRET
  ) {
    return undefined;
  }
  const address = new URL(url);
  if (
    address.protocol !== 'rediss:' &&
    !(address.protocol === 'redis:' && ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname))
  ) {
    throw new Error('Benchmark Redis requires TLS outside loopback');
  }
  const redis = new Redis(url, {
    lazyConnect: true,
    enableAutoPipelining: true,
    connectTimeout: 200,
    commandTimeout: 200,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
  });
  redis.on('error', () => {
    /* Database reads remain available during a cache outage. */
  });
  const urlPrimary = env.DOCUMENSO_BENCHMARK_PRIMARY_URL;
  return new BenchmarkCache(redis, key, edgeInvalidator(env), urlPrimary ? primaryHeaders(urlPrimary) : undefined);
};
