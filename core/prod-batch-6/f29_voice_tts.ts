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

export const F29_FEATURE_CODE = 'R33-F29';
export const F29_EVENT_TYPE = 'com.signet.r33.r02_multilingual_tts_r10_voice_command_mode.v1';

export const f29CreateSchema = z.object({
  locale: z.string().min(2).max(16).default('en-US'),
  codec: z.enum(['OPUS_24K', 'PCM_16K']),
  mode: z.enum(['TTS_READOUT', 'VOICE_COMMAND']),
  transcriptText: z.string().min(1).max(2000),
  vadSpeechProbability: z.number().min(0).max(1).default(0.92),
  ttfaMs: z.number().nonnegative().default(140),
});

export const f29UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['STREAMING', 'COMPLETED', 'SILENCE_ENDPOINTED', 'CANCELLED']),
  note: z.string().max(512).optional(),
});

export type F29CreateInput = z.infer<typeof f29CreateSchema>;
export type F29UpdateInput = z.infer<typeof f29UpdateSchema>;

export type F29AudioChunkPlan = {
  chunkCount: number;
  vadEndpointDetected: boolean;
  withinSla: boolean;
  audioManifestSha256Hex: string;
};

export type F29PayloadState = {
  locale: string;
  codec: F29CreateInput['codec'];
  mode: F29CreateInput['mode'];
  transcriptText: string;
  vadSpeechProbability: number;
  ttfaMs: number;
  chunkCount: number;
  vadEndpointDetected: boolean;
  withinSla: boolean;
  audioManifestSha256Hex: string;
  audioManifestSignatureHex: string;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F29ServiceResult<TData> =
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

export const planVoiceAudioChunks = (input: F29CreateInput): F29AudioChunkPlan => {
  const chunkCount = Math.max(1, Math.ceil(input.transcriptText.length / 120));
  const vadEndpointDetected = input.vadSpeechProbability >= 0.5;
  const withinSla = input.ttfaMs < 220;
  const audioManifestSha256Hex = computePayloadHash({
    locale: input.locale,
    codec: input.codec,
    mode: input.mode,
    transcriptText: input.transcriptText,
    chunkCount,
    vadEndpointDetected,
  });

  return {
    chunkCount,
    vadEndpointDetected,
    withinSla,
    audioManifestSha256Hex,
  };
};

export const createF29VoiceTtsService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createAudioSession = async (
    principal: ProdPrincipal,
    rawInput: F29CreateInput,
    idempotencyKey: string,
  ): Promise<
    F29ServiceResult<{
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
        message: 'Multilingual TTS and voice command service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for voice TTS audio session creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const audioPlan = planVoiceAudioChunks(rawInput);
    const requestHash = computePayloadHash({
      locale: rawInput.locale,
      codec: rawInput.codec,
      mode: rawInput.mode,
      transcriptText: rawInput.transcriptText,
      vadSpeechProbability: rawInput.vadSpeechProbability,
      ttfaMs: rawInput.ttfaMs,
      audioManifestSha256Hex: audioPlan.audioManifestSha256Hex,
    });

    const audioManifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${audioPlan.audioManifestSha256Hex}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'STREAMING',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F29_EVENT_TYPE,
      source: '/api/v2/documenso/voice-tts',
      subject: audioPlan.audioManifestSha256Hex,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        locale: rawInput.locale,
        codec: rawInput.codec,
        mode: rawInput.mode,
        chunkCount: audioPlan.chunkCount,
        vadEndpointDetected: audioPlan.vadEndpointDetected,
        withinSla: audioPlan.withinSla,
        audioManifestSha256Hex: audioPlan.audioManifestSha256Hex,
        audioManifestSignatureHex,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F29PayloadState = {
      locale: rawInput.locale,
      codec: rawInput.codec,
      mode: rawInput.mode,
      transcriptText: rawInput.transcriptText,
      vadSpeechProbability: rawInput.vadSpeechProbability,
      ttfaMs: rawInput.ttfaMs,
      chunkCount: audioPlan.chunkCount,
      vadEndpointDetected: audioPlan.vadEndpointDetected,
      withinSla: audioPlan.withinSla,
      audioManifestSha256Hex: audioPlan.audioManifestSha256Hex,
      audioManifestSignatureHex,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'STREAMING',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: audioPlan.chunkCount,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different voice TTS session payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F29PayloadState>;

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

  const getAudioSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F29ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'Voice TTS audio session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F29PayloadState>;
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

  const listAudioSessions = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F29ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateAudioSession = async (
    principal: ProdPrincipal,
    id: string,
    input: F29UpdateInput,
  ): Promise<
    F29ServiceResult<{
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
        message: 'Voice TTS audio session not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F29PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash({
        status: input.status,
        audioManifestSha256Hex: prevPayload.audioManifestSha256Hex,
        note: input.note,
      }),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F29_EVENT_TYPE,
      source: '/api/v2/documenso/voice-tts',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        audioManifestSha256Hex: prevPayload.audioManifestSha256Hex,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F29PayloadState = {
      ...prevPayload,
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
            ? 'Optimistic lock version mismatch; refresh the voice TTS audio session and retry'
            : 'Voice TTS audio session not found',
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

  const deleteAudioSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F29ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'Voice TTS audio session not found or already deleted',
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

  const formatSseForAudioSession = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F29ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getAudioSession(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F29PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F29_EVENT_TYPE,
        source: '/api/v2/documenso/voice-tts',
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
    createAudioSession,
    getAudioSession,
    listAudioSessions,
    updateAudioSession,
    deleteAudioSession,
    formatSseForAudioSession,
  };
};
