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
  sha256Hex,
  verifyAuditChain,
} from '../prod-batch-1/shared_primitives';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';

export const F24_FEATURE_CODE = 'R33-F24';
export const F24_EVENT_TYPE = 'com.signet.r33.r01_deterministic_pdf_branded_report_export.v1';

export const f24SectionSchema = z.object({
  heading: z.string().min(1).max(200),
  body: z.string().min(1).max(8000),
});

export const f24CreateSchema = z.object({
  templateId: z.string().min(1).max(128),
  pdfConformance: z.enum(['PDF_A_1B', 'PDF_A_2B', 'PDF_A_3B']),
  brandTitle: z.string().min(1).max(160),
  brandAccentHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#111827'),
  sections: z.array(f24SectionSchema).min(1).max(50),
  renderLatencyMs: z.number().min(0).default(120),
});

export const f24UpdateSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(['QUEUED', 'RENDERED', 'VERIFIED', 'FAILED', 'ARCHIVED']),
  note: z.string().max(512).optional(),
});

export type F24Section = z.infer<typeof f24SectionSchema>;
export type F24CreateInput = z.infer<typeof f24CreateSchema>;
export type F24UpdateInput = z.infer<typeof f24UpdateSchema>;

export type F24HtmlAstNode = {
  tag: string;
  attrs: Record<string, string>;
  children: Array<F24HtmlAstNode | string>;
};

export type F24DeterministicPdfManifest = {
  templateId: string;
  pdfConformance: F24CreateInput['pdfConformance'];
  brandTitle: string;
  brandAccentHex: string;
  sections: F24Section[];
  htmlAst: F24HtmlAstNode;
  canonicalHtmlAstJson: string;
  artifactSha256Hex: string;
  renderLatencyMs: number;
  withinSla: boolean;
};

export type F24PayloadState = {
  templateId: string;
  pdfConformance: F24CreateInput['pdfConformance'];
  brandTitle: string;
  brandAccentHex: string;
  sections: F24Section[];
  canonicalHtmlAstJson: string;
  artifactSha256Hex: string;
  manifestSignatureHex: string;
  renderLatencyMs: number;
  withinSla: boolean;
  note?: string;
  auditChain: AuditTransition[];
  latestEvent: CloudEventEnvelope<Record<string, unknown>>;
};

export type F24ServiceResult<TData> =
  | {
      ok: true;
      status: 200 | 201;
      data: TData;
      latencyMs: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 429 | 503;
      code: string;
      message: string;
      latencyMs: number;
    };

export const sanitizeExportText = (raw: string): string => {
  return raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<\/?script\b[^>]*>/gi, '')
    .replace(/javascript\s*:/gi, '')
    .replace(/\bon\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .trim();
};

export const buildDeterministicPdfManifest = (input: F24CreateInput): F24DeterministicPdfManifest => {
  const cleanTitle = sanitizeExportText(input.brandTitle);
  const cleanAccentHex = input.brandAccentHex.toLowerCase();
  const cleanSections: F24Section[] = input.sections.map((section) => ({
    heading: sanitizeExportText(section.heading),
    body: sanitizeExportText(section.body),
  }));

  const htmlAst: F24HtmlAstNode = {
    tag: 'article',
    attrs: {
      'data-conformance': input.pdfConformance,
      'data-template-id': input.templateId,
    },
    children: [
      {
        tag: 'header',
        attrs: {
          'data-accent': cleanAccentHex,
        },
        children: [
          {
            tag: 'h1',
            attrs: {},
            children: [cleanTitle],
          },
        ],
      },
      ...cleanSections.map(
        (section, index): F24HtmlAstNode => ({
          tag: 'section',
          attrs: {
            'data-index': String(index),
          },
          children: [
            {
              tag: 'h2',
              attrs: {},
              children: [section.heading],
            },
            {
              tag: 'p',
              attrs: {},
              children: [section.body],
            },
          ],
        }),
      ),
    ],
  };

  const canonicalHtmlAstJson = JSON.stringify(htmlAst);
  const artifactSha256Hex = sha256Hex(canonicalHtmlAstJson);
  const withinSla = input.renderLatencyMs < 900;

  return {
    templateId: input.templateId,
    pdfConformance: input.pdfConformance,
    brandTitle: cleanTitle,
    brandAccentHex: cleanAccentHex,
    sections: cleanSections,
    htmlAst,
    canonicalHtmlAstJson,
    artifactSha256Hex,
    renderLatencyMs: input.renderLatencyMs,
    withinSla,
  };
};

export const createF24PdfExportService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createExportJob = async (
    principal: ProdPrincipal,
    rawInput: F24CreateInput,
    idempotencyKey: string,
  ): Promise<
    F24ServiceResult<{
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
        message: 'Deterministic PDF export service is temporarily degraded; retry after cooldown',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Per-tenant rate limit exceeded for PDF export operations',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const manifest = buildDeterministicPdfManifest(rawInput);

    const requestHash = computePayloadHash({
      templateId: manifest.templateId,
      pdfConformance: manifest.pdfConformance,
      brandTitle: manifest.brandTitle,
      brandAccentHex: manifest.brandAccentHex,
      artifactSha256Hex: manifest.artifactSha256Hex,
      renderLatencyMs: manifest.renderLatencyMs,
    });

    const manifestSignatureHex = hmacSha256Hex(
      `${principal.tenantId}:${manifest.templateId}:${manifest.pdfConformance}:${manifest.artifactSha256Hex}:${requestHash}`,
      deps.getSigningSecret(),
    );

    const auditChain = appendAuditTransition([], {
      fromStatus: 'INIT',
      toStatus: 'RENDERED',
      actorId: principal.actorId,
      payloadHash: requestHash,
    });
    const latestAuditChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? '';

    const event = createCloudEvent({
      type: F24_EVENT_TYPE,
      source: '/api/v2/documenso/pdf-export',
      subject: manifest.templateId,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        templateId: manifest.templateId,
        pdfConformance: manifest.pdfConformance,
        artifactSha256Hex: manifest.artifactSha256Hex,
        manifestSignatureHex,
        withinSla: manifest.withinSla,
        auditChecksum: latestAuditChecksum,
      },
    });

    const payloadState: F24PayloadState = {
      templateId: manifest.templateId,
      pdfConformance: manifest.pdfConformance,
      brandTitle: manifest.brandTitle,
      brandAccentHex: manifest.brandAccentHex,
      sections: manifest.sections,
      canonicalHtmlAstJson: manifest.canonicalHtmlAstJson,
      artifactSha256Hex: manifest.artifactSha256Hex,
      manifestSignatureHex,
      renderLatencyMs: manifest.renderLatencyMs,
      withinSla: manifest.withinSla,
      auditChain,
      latestEvent: event,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey,
        requestHash,
        status: 'RENDERED',
        payloadJson: payloadState as unknown as Record<string, unknown>,
        auditChecksum: latestAuditChecksum,
        unitsConsumed: 1,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Idempotency-Key was already used with a different PDF export payload',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const persistedPayload = persisted.record.payload_json as Partial<F24PayloadState>;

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

  const getExportJob = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F24ServiceResult<{ record: FeatureStateRow; auditValid: boolean }>> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: 'PDF export job not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const payload = record.payload_json as Partial<F24PayloadState>;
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

  const listExportJobs = async (
    principal: ProdPrincipal,
    limit = 50,
  ): Promise<F24ServiceResult<{ items: FeatureStateRow[] }>> => {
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

  const updateExportJob = async (
    principal: ProdPrincipal,
    id: string,
    input: F24UpdateInput,
  ): Promise<
    F24ServiceResult<{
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
        message: 'PDF export job not found for authenticated tenant',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const prevPayload = existing.payload_json as F24PayloadState;
    const prevChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const nextChain = appendAuditTransition(prevChain, {
      fromStatus: existing.status,
      toStatus: input.status,
      actorId: principal.actorId,
      payloadHash: computePayloadHash(input),
    });
    const nextAuditChecksum = nextChain[nextChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const event = createCloudEvent({
      type: F24_EVENT_TYPE,
      source: '/api/v2/documenso/pdf-export',
      subject: existing.id,
      data: {
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        fromStatus: existing.status,
        toStatus: input.status,
        version: input.expectedVersion + 1,
        auditChecksum: nextAuditChecksum,
      },
    });

    const nextPayload: F24PayloadState = {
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
            ? 'Optimistic lock version mismatch; refresh the export job and retry'
            : 'PDF export job not found',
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

  const deleteExportJob = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F24ServiceResult<{ deleted: boolean; ledgerPreserved: true }>> => {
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
        message: 'PDF export job not found or already deleted',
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

  const formatSseForExportJob = async (
    principal: ProdPrincipal,
    id: string,
  ): Promise<F24ServiceResult<{ sseFrame: string }>> => {
    const startMark = performance.now();
    const found = await getExportJob(principal, id);

    if (!found.ok) {
      return found;
    }

    const payload = found.data.record.payload_json as Partial<F24PayloadState>;
    const event =
      payload.latestEvent ??
      createCloudEvent({
        type: F24_EVENT_TYPE,
        source: '/api/v2/documenso/pdf-export',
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
    createExportJob,
    getExportJob,
    listExportJobs,
    updateExportJob,
    deleteExportJob,
    formatSseForExportJob,
  };
};
