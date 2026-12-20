import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { performance } from 'node:perf_hooks';

export type AuditTransition = {
  sequence: number;
  fromStatus: string;
  toStatus: string;
  actorId: string;
  timestamp: string;
  previousChecksum: string;
  auditChecksum: string;
  payloadHash: string;
};

export type CloudEventEnvelope<TData = Record<string, unknown>> = {
  specversion: '1.0';
  id: string;
  source: string;
  type: string;
  subject: string;
  time: string;
  datacontenttype: 'application/json';
  data: TData;
};

export type DagNodeInput = {
  id: string;
  dependsOn: string[];
};

export type DagValidationResult =
  | {
      ok: true;
      orderedIds: string[];
      depth: number;
      edgeCount: number;
    }
  | {
      ok: false;
      code: 'DAG_CYCLE_DETECTED' | 'DAG_LIMIT_EXCEEDED' | 'DAG_INVALID_REFERENCE' | 'DAG_DUPLICATE_NODE';
      message: string;
    };

export const GENESIS_CHECKSUM = '0'.repeat(64);
export const CIRCUIT_FAILURE_THRESHOLD = 5;
export const CIRCUIT_OPEN_WINDOW_MS = 30_000;

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const entries = sortedKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);

  return `{${entries.join(',')}}`;
};

export const sha256Hex = (input: string): string => {
  return createHash('sha256').update(input, 'utf8').digest('hex');
};

export const computePayloadHash = (payload: unknown): string => {
  return sha256Hex(canonicalJson(payload));
};

export const hmacSha256Hex = (message: string, secret: string): string => {
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
};

export const verifyHmacSha256Hex = (message: string, secret: string, providedHex: string): boolean => {
  const expected = hmacSha256Hex(message, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(providedHex, 'utf8');

  if (a.length !== b.length) {
    return false;
  }

  return timingSafeEqual(a, b);
};

export const encryptAes256Gcm = (
  plaintext: string,
  secret: string,
): {
  ivHex: string;
  authTagHex: string;
  ciphertextHex: string;
} => {
  const key = createHash('sha256').update(secret, 'utf8').digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    ciphertextHex: encrypted.toString('hex'),
  };
};

export const decryptAes256Gcm = (
  envelope: {
    ivHex: string;
    authTagHex: string;
    ciphertextHex: string;
  },
  secret: string,
): string => {
  const key = createHash('sha256').update(secret, 'utf8').digest();
  const iv = Buffer.from(envelope.ivHex, 'hex');
  const authTag = Buffer.from(envelope.authTagHex, 'hex');
  const ciphertext = Buffer.from(envelope.ciphertextHex, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
};

export const appendAuditTransition = (
  chain: readonly AuditTransition[],
  input: {
    fromStatus: string;
    toStatus: string;
    actorId: string;
    payloadHash: string;
    timestamp?: string;
  },
): AuditTransition[] => {
  const sequence = chain.length;
  const previousChecksum = sequence === 0 ? GENESIS_CHECKSUM : (chain[sequence - 1]?.auditChecksum ?? GENESIS_CHECKSUM);
  const timestamp = input.timestamp ?? new Date().toISOString();
  const preimage = canonicalJson({
    sequence,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    actorId: input.actorId,
    timestamp,
    previousChecksum,
    payloadHash: input.payloadHash,
  });

  const nextEntry: AuditTransition = {
    sequence,
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    actorId: input.actorId,
    timestamp,
    previousChecksum,
    auditChecksum: sha256Hex(preimage),
    payloadHash: input.payloadHash,
  };

  return [...chain, nextEntry];
};

export const verifyAuditChain = (
  chain: readonly AuditTransition[],
): {
  valid: boolean;
  brokenAtSequence?: number;
} => {
  let expectedPrev = GENESIS_CHECKSUM;

  for (let i = 0; i < chain.length; i += 1) {
    const entry = chain[i];
    if (!entry || entry.sequence !== i || entry.previousChecksum !== expectedPrev) {
      return { valid: false, brokenAtSequence: i };
    }

    const preimage = canonicalJson({
      sequence: entry.sequence,
      fromStatus: entry.fromStatus,
      toStatus: entry.toStatus,
      actorId: entry.actorId,
      timestamp: entry.timestamp,
      previousChecksum: entry.previousChecksum,
      payloadHash: entry.payloadHash,
    });

    if (sha256Hex(preimage) !== entry.auditChecksum) {
      return { valid: false, brokenAtSequence: i };
    }

    expectedPrev = entry.auditChecksum;
  }

  return { valid: true };
};

export const validateBoundedDag = (
  nodes: readonly DagNodeInput[],
  limits: {
    maxNodes?: number;
    maxDepth?: number;
    maxEdges?: number;
  } = {},
): DagValidationResult => {
  const maxNodes = limits.maxNodes ?? 32;
  const maxDepth = limits.maxDepth ?? 8;
  const maxEdges = limits.maxEdges ?? 64;

  if (nodes.length === 0 || nodes.length > maxNodes) {
    return {
      ok: false,
      code: 'DAG_LIMIT_EXCEEDED',
      message: `DAG node count ${nodes.length} must be between 1 and ${maxNodes}`,
    };
  }

  const nodeSet = new Set<string>();
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  let edgeCount = 0;

  for (const node of nodes) {
    if (nodeSet.has(node.id)) {
      return {
        ok: false,
        code: 'DAG_DUPLICATE_NODE',
        message: `Duplicate DAG node ID: ${node.id}`,
      };
    }
    nodeSet.add(node.id);
    inDegree.set(node.id, 0);
    adjacency.set(node.id, []);
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!nodeSet.has(dep)) {
        return {
          ok: false,
          code: 'DAG_INVALID_REFERENCE',
          message: `Node ${node.id} depends on unknown node ${dep}`,
        };
      }
      edgeCount += 1;
      if (edgeCount > maxEdges) {
        return {
          ok: false,
          code: 'DAG_LIMIT_EXCEEDED',
          message: `DAG edge count exceeded maximum of ${maxEdges}`,
        };
      }
      adjacency.get(dep)?.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  const depthMap = new Map<string, number>();

  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
      depthMap.set(id, 1);
    }
  }
  queue.sort();

  const orderedIds: string[] = [];
  let maxComputedDepth = 0;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) {
      break;
    }

    orderedIds.push(current);
    const currentDepth = depthMap.get(current) ?? 1;
    if (currentDepth > maxComputedDepth) {
      maxComputedDepth = currentDepth;
    }

    const neighbors = [...(adjacency.get(current) ?? [])].sort();
    for (const nextId of neighbors) {
      const nextDepth = Math.max(depthMap.get(nextId) ?? 1, currentDepth + 1);
      depthMap.set(nextId, nextDepth);
      const remaining = (inDegree.get(nextId) ?? 1) - 1;
      inDegree.set(nextId, remaining);
      if (remaining === 0) {
        queue.push(nextId);
        queue.sort();
      }
    }
  }

  if (orderedIds.length !== nodes.length) {
    return {
      ok: false,
      code: 'DAG_CYCLE_DETECTED',
      message: 'DAG contains a cycle and failed Kahn topological sort',
    };
  }

  if (maxComputedDepth > maxDepth) {
    return {
      ok: false,
      code: 'DAG_LIMIT_EXCEEDED',
      message: `DAG depth ${maxComputedDepth} exceeds maximum allowed depth ${maxDepth}`,
    };
  }

  return {
    ok: true,
    orderedIds,
    depth: maxComputedDepth,
    edgeCount,
  };
};

export const createTenantResilienceController = (options?: {
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
  nowMs?: () => number;
}) => {
  const nowFn = options?.nowMs ?? (() => Date.now());
  const capacity = options?.rateLimitCapacity ?? 60;
  const refillPerSec = options?.rateLimitRefillPerSec ?? 30;

  const degradedTenants = new Set<string>();
  const failuresByTenant = new Map<string, number[]>();
  const bucketsByTenant = new Map<string, { tokens: number; lastRefillMs: number }>();

  const consumeRateLimit = (tenantId: string): { allowed: boolean; remaining: number } => {
    const now = nowFn();
    const current = bucketsByTenant.get(tenantId) ?? {
      tokens: capacity,
      lastRefillMs: now,
    };

    const elapsedSec = Math.max(0, (now - current.lastRefillMs) / 1000);
    const refilled = Math.min(capacity, current.tokens + elapsedSec * refillPerSec);

    if (refilled < 1) {
      bucketsByTenant.set(tenantId, {
        tokens: refilled,
        lastRefillMs: now,
      });
      return { allowed: false, remaining: 0 };
    }

    const nextTokens = refilled - 1;
    bucketsByTenant.set(tenantId, {
      tokens: nextTokens,
      lastRefillMs: now,
    });

    return { allowed: true, remaining: Math.floor(nextTokens) };
  };

  const recordTenantFailure = (tenantId: string): { circuitOpen: boolean; failureCount: number } => {
    const now = nowFn();
    const windowStart = now - CIRCUIT_OPEN_WINDOW_MS;
    const recent = (failuresByTenant.get(tenantId) ?? []).filter((ts) => ts >= windowStart);
    recent.push(now);
    failuresByTenant.set(tenantId, recent);

    if (recent.length >= CIRCUIT_FAILURE_THRESHOLD) {
      degradedTenants.add(tenantId);
      return { circuitOpen: true, failureCount: recent.length };
    }

    return { circuitOpen: false, failureCount: recent.length };
  };

  const recordTenantSuccess = (tenantId: string): void => {
    failuresByTenant.delete(tenantId);
    degradedTenants.delete(tenantId);
  };

  const isTenantDegraded = (tenantId: string): boolean => {
    const now = nowFn();
    const windowStart = now - CIRCUIT_OPEN_WINDOW_MS;
    const recent = (failuresByTenant.get(tenantId) ?? []).filter((ts) => ts >= windowStart);
    if (recent.length < CIRCUIT_FAILURE_THRESHOLD) {
      degradedTenants.delete(tenantId);
      return false;
    }
    return degradedTenants.has(tenantId);
  };

  return {
    consumeRateLimit,
    recordTenantFailure,
    recordTenantSuccess,
    isTenantDegraded,
  };
};

export const createCloudEvent = <TData extends Record<string, unknown>>(params: {
  type: string;
  source: string;
  subject: string;
  data: TData;
}): CloudEventEnvelope<TData> => {
  return {
    specversion: '1.0',
    id: `evt_${randomUUID()}`,
    source: params.source,
    type: params.type,
    subject: params.subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: params.data,
  };
};

export const formatCloudEventSse = <TData extends Record<string, unknown>>(
  event: CloudEventEnvelope<TData>,
): string => {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
};

export const measureServerLatencyMs = (startMark: number): number => {
  return Number(Math.max(0, performance.now() - startMark).toFixed(3));
};
