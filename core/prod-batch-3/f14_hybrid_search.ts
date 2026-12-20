import { performance } from 'node:perf_hooks';
import { z } from 'zod';

import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  hmacSha256Hex,
  measureServerLatencyMs,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F14_FEATURE_CODE = 'R33-F14';
export const F14_EVENT_TYPE = 'com.signet.r33.r24_hybrid_lexical_vector_search_adapter.v1';

export const f14DocumentSchema = z.object({
  docId: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  text: z.string().min(1).max(16384),
  embedding: z.array(z.number().finite()).min(2).max(64),
});

export const f14CreateSchema = z.object({
  indexName: z.string().min(1).max(128),
  queryText: z.string().min(1).max(1024),
  queryVector: z.array(z.number().finite()).min(2).max(64),
  topK: z.number().int().min(1).max(50).default(10),
  rrfK: z.number().int().min(1).max(200).default(60),
  documents: z.array(f14DocumentSchema).min(1).max(100),
});

export const f14UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['SYNCED', 'INDEXING', 'REINDEX_REQUIRED', 'ARCHIVED']),
  checkpointCursor: z.string().min(1).max(256).optional(),
  note: z.string().max(512).optional(),
});

export type F14DocumentInput = z.infer<typeof f14DocumentSchema>;
export type F14CreateInput = z.infer<typeof f14CreateSchema>;
export type F14UpdateInput = z.infer<typeof f14UpdateSchema>;

export type F14RankedResult = {
  docId: string;
  title: string;
  lexicalScore: number;
  vectorScore: number;
  lexicalRank: number;
  vectorRank: number;
  rrfScore: number;
};

export type F14PayloadState = {
  indexName: string;
  queryText: string;
  queryVectorDimensions: number;
  topK: number;
  rrfK: number;
  indexedDocumentCount: number;
  rankedResults: F14RankedResult[];
  checkpointSignatureHex: string;
  checkpointCursor?: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F14ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

const tokenize = (input: string): string[] => {
  return input
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
};

export const computeCosineSimilarity = (a: readonly number[], b: readonly number[]): number => {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }

  let dotProduct = 0;
  let normASq = 0;
  let normBSq = 0;

  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;

    if (!Number.isFinite(av) || !Number.isFinite(bv)) {
      return 0;
    }

    dotProduct += av * bv;
    normASq += av * av;
    normBSq += bv * bv;
  }

  if (normASq <= 0 || normBSq <= 0) {
    return 0;
  }

  const denominator = Math.sqrt(normASq) * Math.sqrt(normBSq);
  if (!Number.isFinite(denominator) || denominator === 0) {
    return 0;
  }

  const clamped = Math.max(-1, Math.min(1, dotProduct / denominator));
  return Number(clamped.toFixed(6));
};

export const runHybridBm25VectorRrf = (
  queryText: string,
  queryVector: readonly number[],
  documents: readonly F14DocumentInput[],
  topK = 10,
  rrfK = 60,
): F14RankedResult[] => {
  if (documents.length === 0 || topK <= 0) {
    return [];
  }

  const queryTerms = Array.from(new Set(tokenize(queryText)));
  const docTokenLists = documents.map((doc) => tokenize(`${doc.title} ${doc.text}`));
  const totalTokens = docTokenLists.reduce((acc, tokens) => acc + tokens.length, 0);
  const avgDocLen = Math.max(1, totalTokens / documents.length);

  const termCountsPerDoc = docTokenLists.map((tokens) => {
    const counts = new Map<string, number>();
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    return counts;
  });

  const docFrequencies = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const counts of termCountsPerDoc) {
      if ((counts.get(term) ?? 0) > 0) {
        df += 1;
      }
    }
    docFrequencies.set(term, df);
  }

  const k1 = 1.5;
  const b = 0.75;
  const docCount = documents.length;

  const rawLexicalScores = documents.map((_doc, idx) => {
    const counts = termCountsPerDoc[idx];
    const docLen = docTokenLists[idx]?.length ?? 0;

    if (!counts || queryTerms.length === 0) {
      return 0;
    }

    let score = 0;
    for (const term of queryTerms) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) {
        continue;
      }

      const df = docFrequencies.get(term) ?? 0;
      const idf = Math.log((docCount - df + 0.5) / (df + 0.5) + 1);
      const numerator = tf * (k1 + 1);
      const denominator = tf + k1 * (1 - b + b * (docLen / avgDocLen));
      score += idf * (numerator / denominator);
    }

    return score;
  });

  const maxLexical = rawLexicalScores.reduce((max, val) => (val > max ? val : max), 0);

  const scoredDocs = documents.map((doc, idx) => {
    const rawLex = rawLexicalScores[idx] ?? 0;
    const lexicalScore = maxLexical > 0 ? Number((rawLex / maxLexical).toFixed(6)) : 0;
    const vectorScore = computeCosineSimilarity(queryVector, doc.embedding);

    return {
      docId: doc.docId,
      title: doc.title,
      lexicalScore,
      vectorScore,
    };
  });

  const lexicalSorted = [...scoredDocs].sort(
    (a, bDoc) => bDoc.lexicalScore - a.lexicalScore || a.docId.localeCompare(bDoc.docId),
  );
  const vectorSorted = [...scoredDocs].sort(
    (a, bDoc) => bDoc.vectorScore - a.vectorScore || a.docId.localeCompare(bDoc.docId),
  );

  const lexicalRankMap = new Map<string, number>();
  lexicalSorted.forEach((item, index) => {
    lexicalRankMap.set(item.docId, index + 1);
  });

  const vectorRankMap = new Map<string, number>();
  vectorSorted.forEach((item, index) => {
    vectorRankMap.set(item.docId, index + 1);
  });

  const fused: F14RankedResult[] = scoredDocs.map((item) => {
    const lexicalRank = lexicalRankMap.get(item.docId) ?? scoredDocs.length;
    const vectorRank = vectorRankMap.get(item.docId) ?? scoredDocs.length;
    const rrfScore = Number((1 / (rrfK + lexicalRank) + 1 / (rrfK + vectorRank)).toFixed(6));

    return {
      docId: item.docId,
      title: item.title,
      lexicalScore: item.lexicalScore,
      vectorScore: item.vectorScore,
      lexicalRank,
      vectorRank,
      rrfScore,
    };
  });

  return fused
    .sort(
      (a, bDoc) =>
        bDoc.rrfScore - a.rrfScore ||
        bDoc.vectorScore - a.vectorScore ||
        bDoc.lexicalScore - a.lexicalScore ||
        a.docId.localeCompare(bDoc.docId),
    )
    .slice(0, topK);
};

export const createF14HybridSearchService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createCheckpoint = async (
    principal: ProdPrincipal,
    rawInput: F14CreateInput,
    idempotencyKey: string,
  ): Promise<
    F14ServiceResult<{
      record: FeatureStateRow;
      replayed: boolean;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Hybrid lexical-vector search adapter is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for hybrid lexical-vector search adapter',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rankedResults = runHybridBm25VectorRrf(
      rawInput.queryText,
      rawInput.queryVector,
      rawInput.documents,
      rawInput.topK,
      rawInput.rrfK,
    );
    const requestHash = computePayloadHash(rawInput);
    const checkpointSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${rawInput.indexName}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'SYNCED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F14_EVENT_TYPE,
      source: '/api/v2/documenso/hybrid-search',
      subject: rawInput.indexName,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        indexName: rawInput.indexName,
        indexedDocumentCount: rawInput.documents.length,
        returnedCount: rankedResults.length,
        checkpointSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F14PayloadState = {
      indexName: rawInput.indexName,
      queryText: rawInput.queryText,
      queryVectorDimensions: rawInput.queryVector.length,
      topK: rawInput.topK,
      rrfK: rawInput.rrfK,
      indexedDocumentCount: rawInput.documents.length,
      rankedResults,
      checkpointSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'SYNCED',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: rawInput.documents.length,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different hybrid search payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F14PayloadState>;

      return {
        ok: true,
        status: persisted.outcome === 'CREATED' ? 201 : 200,
        data: {
          record: persisted.record,
          replayed: persisted.outcome === 'REPLAYED',
          event: persistedPayload.latestEvent ?? event,
        },
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      throw error;
    }
  };

  const getCheckpoint = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F14ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Hybrid search checkpoint not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F14PayloadState>;
    const verification = verifyAuditChain(payload.auditChain ?? []);

    return {
      ok: true,
      status: 200,
      data: {
        record,
        auditValid: verification.valid,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const listCheckpoints = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F14ServiceResult<{ items: FeatureStateRow[] }>> => {
    const startMark = performance.now();
    const items = await deps.repository.listByTenant(principal.tenantId, limit);

    return {
      ok: true,
      status: 200,
      data: {
        items,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const updateCheckpoint = async (
    principal: ProdPrincipal,
    id: string,
    input: F14UpdateInput,
  ): Promise<
    F14ServiceResult<{
      record: FeatureStateRow;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }>
  > => {
    const startMark = performance.now();
    const existing = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Hybrid search checkpoint not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F14PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F14_EVENT_TYPE,
      source: '/api/v2/documenso/hybrid-search',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        checkpointCursor: input.checkpointCursor ?? prevPayload.checkpointCursor,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F14PayloadState = {
      ...prevPayload,
      checkpointCursor: input.checkpointCursor ?? prevPayload.checkpointCursor,
      note: input.note ?? prevPayload.note,
      auditChain: nextChain,
      latestEvent: event,
    };

    const updated = await deps.repository.updateWithOptimisticLock({
      tenantId: principal.tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payloadJson: nextPayload as unknown as Record<string, unknown>,
      auditChecksum: nextAuditChecksum,
    });

    if (!updated.ok) {
      return {
        ok: false,
        status: updated.reason === 'NOT_FOUND' ? 404 : 409,
        code: updated.reason,
        message:
          updated.reason === 'VERSION_CONFLICT'
            ? 'Optimistic lock version mismatch; refresh the checkpoint and retry'
            : 'Hybrid search checkpoint not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        record: updated.record,
        event,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const deleteCheckpoint = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F14ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
    const startMark = performance.now();
    const res = await deps.repository.softDeletePreservingLedger({
      tenantId: principal.tenantId,
      id,
    });

    if (!res.deleted) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Hybrid search checkpoint not found or already deleted',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        deleted: true,
        ledgerPreserved: true,
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const formatSseForCheckpoint = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F14ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getCheckpoint(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F14PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F14_EVENT_TYPE,
        source: '/api/v2/documenso/hybrid-search',
        subject: found.data.record.id,
        data: {
          status: found.data.record.status,
          version: found.data.record.version,
          auditChecksum: found.data.record.audit_checksum,
        },
      });

    return {
      ok: true,
      status: 200,
      data: {
        sseFrame: formatCloudEventSse(event),
      },
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  return {
    createCheckpoint,
    getCheckpoint,
    listCheckpoints,
    updateCheckpoint,
    deleteCheckpoint,
    formatSseForCheckpoint,
  };
};
