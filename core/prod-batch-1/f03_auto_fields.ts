import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import type { PlacementProvider, Suggestion } from './f03_r38';
import type { FeatureStateRepository, FeatureStateRow } from './prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  measureServerLatencyMs,
  sha256Hex,
} from './shared_primitives';

export const F03_FEATURE_CODE = 'R33-F03';
export const F03_CLOUD_EVENT_TYPE = 'com.signet.r33.r34_ocr_r38_ai_auto_field_placement.v1';
export const F03_EVENT_SOURCE = '/documenso/r34-ocr-r38-ai-auto-field-placement';

export const f03FieldTypeSchema = z.enum(['SIGNATURE', 'DATE', 'INITIALS', 'NAME', 'EMAIL', 'TEXT', 'CHECKBOX']);

export const f03OcrTokenSchema = z
  .object({
    text: z
      .string()
      .max(256)
      .transform((value) => value.normalize('NFKC').trim())
      .pipe(
        z
          .string()
          .min(1)
          .max(256)
          .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), 'Control characters are not valid OCR input'),
      ),
    page: z.number().int().min(1).max(10000),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
    confidence: z.number().min(0).max(1).optional(),
  })
  .refine((box) => box.x + box.width <= 1 && box.y + box.height <= 1, 'Token box exceeds the page');

export const f03FieldDeltaSchema = z.object({
  fieldId: z.string().min(1).max(128),
  fieldType: f03FieldTypeSchema,
  recipientRole: z.string().min(1).max(64).default('SIGNER_1'),
  page: z.number().int().min(1).max(10000),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().gt(0).max(1),
  height: z.number().gt(0).max(1),
  confidence: z.number().min(0).max(1).default(1),
  lamportClock: z.number().int().safe().min(0),
  actorId: z.string().min(1).max(128).optional(),
  vectorClock: z.record(z.string(), z.number().int().safe().min(0)).optional(),
  operation: z.enum(['UPSERT', 'DELETE']).default('UPSERT'),
  label: z.string().max(128).optional(),
});

export const f03CreateSchema = z.object({
  documentId: z.string().min(1).max(128),
  documentName: z.string().min(1).max(256).optional(),
  mode: z.enum(['HEURISTIC_OCR', 'HYBRID']).default('HEURISTIC_OCR'),
  minConfidence: z.number().min(0).max(1).default(0.5),
  ocrTokens: z.array(f03OcrTokenSchema).max(500).default([]),
  initialDeltas: z.array(f03FieldDeltaSchema).max(200).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const f03UpdateSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(['PROPOSED', 'REVIEWED', 'APPLIED', 'ARCHIVED']).optional(),
  deltas: z.array(f03FieldDeltaSchema).min(1).max(200),
  reason: z.string().min(1).max(500).optional(),
});

export type F03FieldType = z.infer<typeof f03FieldTypeSchema>;
export type F03OcrToken = z.infer<typeof f03OcrTokenSchema>;
export type F03FieldDeltaInput = z.infer<typeof f03FieldDeltaSchema>;
export type F03CreateInput = z.infer<typeof f03CreateSchema>;
export type F03UpdateInput = z.infer<typeof f03UpdateSchema>;

export type PlacedField = {
  fieldId: string;
  fieldType: F03FieldType;
  recipientRole: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  lamportClock: number;
  actorId: string;
  vectorClock: Record<string, number>;
  label?: string;
};

export type FieldDeltaRecord = PlacedField & {
  operation: 'UPSERT' | 'DELETE';
};

type FieldDeletion = Pick<PlacedField, 'fieldId' | 'lamportClock' | 'actorId'>;

export type ReconcileFieldDeltasResult =
  | {
      ok: true;
      fields: PlacedField[];
      deletedFieldIds: string[];
      deletions: FieldDeletion[];
      maxLamportClock: number;
      vectorClock: Record<string, number>;
      appliedDeltaCount: number;
      ignoredStaleDeltaCount: number;
      snapshotChecksum: string;
    }
  | {
      ok: false;
      code: 'INVALID_BOUNDING_BOX' | 'INVALID_CLOCK';
      message: string;
    };

export type ProposedAutoField = PlacedField & {
  sourceAnchorText: string;
  operation: 'UPSERT';
};

export type F03StoredPayload = {
  documentId: string;
  documentName?: string;
  mode: 'HEURISTIC_OCR' | 'HYBRID';
  minConfidence: number;
  fields: PlacedField[];
  deletedFieldIds: string[];
  deletions: FieldDeletion[];
  maxLamportClock: number;
  vectorClock: Record<string, number>;
  snapshotChecksum: string;
  ocrProposalsCount: number;
  auditChain: AuditTransition[];
  metadata?: Record<string, unknown>;
};

export type F03ServiceError = {
  ok: false;
  status: 400 | 404 | 409 | 429 | 503;
  code: string;
  message: string;
  details?: unknown;
  existingId?: string;
  latencyMs: number;
};

export type F03CreateOutcome =
  | {
      ok: true;
      status: 200 | 201;
      outcome: 'CREATED' | 'REPLAYED';
      record: FeatureStateRow;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      latencyMs: number;
    }
  | F03ServiceError;

export type F03GetOutcome =
  | {
      ok: true;
      status: 200;
      record: FeatureStateRow;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      latencyMs: number;
    }
  | F03ServiceError;

export type F03ListOutcome = {
  ok: true;
  status: 200;
  items: FeatureStateRow[];
  count: number;
  latencyMs: number;
};

export type F03UpdateOutcome =
  | {
      ok: true;
      status: 200;
      record: FeatureStateRow;
      reconciliation: Extract<ReconcileFieldDeltasResult, { ok: true }>;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      latencyMs: number;
    }
  | F03ServiceError;

export type F03DeleteOutcome =
  | {
      ok: true;
      status: 200;
      deleted: true;
      id: string;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      sseFrame: string;
      latencyMs: number;
    }
  | F03ServiceError;

type AnchorRule = {
  fieldType: F03FieldType;
  pattern: RegExp;
  exactPattern: RegExp;
  baseWeight: number;
  defaultWidth: number;
  defaultHeight: number;
  label: string;
};

const OCR_ANCHOR_RULES: readonly AnchorRule[] = [
  {
    fieldType: 'SIGNATURE',
    pattern: /\b(sign(?:ature)?(?:\s+here)?|signed\s+by|authorized\s+signature|signer\s+signature)\b/i,
    exactPattern: /^(?:authorized\s+)?signature\s*:?$/i,
    baseWeight: 0.94,
    defaultWidth: 0.24,
    defaultHeight: 0.06,
    label: 'Signature',
  },
  {
    fieldType: 'INITIALS',
    pattern: /\b(initials?(?:\s+here)?|init\.)\b/i,
    exactPattern: /^initials?\s*:?$/i,
    baseWeight: 0.91,
    defaultWidth: 0.1,
    defaultHeight: 0.045,
    label: 'Initials',
  },
  {
    fieldType: 'DATE',
    pattern: /\b(date(?:\s+signed)?|signing\s+date|effective\s+date|dated)\b/i,
    exactPattern: /^date(?:\s+signed)?\s*:?$/i,
    baseWeight: 0.9,
    defaultWidth: 0.16,
    defaultHeight: 0.04,
    label: 'Date Signed',
  },
  {
    fieldType: 'EMAIL',
    pattern: /\b(e-?mail(?:\s+address)?|contact\s+email)\b/i,
    exactPattern: /^e-?mail(?:\s+address)?\s*:?$/i,
    baseWeight: 0.92,
    defaultWidth: 0.24,
    defaultHeight: 0.04,
    label: 'Email Address',
  },
  {
    fieldType: 'NAME',
    pattern: /\b((?:full|printed|print|legal|signer)\s+name|name\s*:)\b/i,
    exactPattern: /^(?:full\s+|printed\s+)?name\s*:?$/i,
    baseWeight: 0.88,
    defaultWidth: 0.22,
    defaultHeight: 0.04,
    label: 'Full Name',
  },
];

const compareStrings = (a: string, b: string): number => {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
};

const compareFieldOrder = (
  a: { lamportClock: number; actorId: string; fieldId: string },
  b: { lamportClock: number; actorId: string; fieldId: string },
): number => {
  if (a.lamportClock !== b.lamportClock) {
    return a.lamportClock - b.lamportClock;
  }

  const actorCmp = compareStrings(a.actorId, b.actorId);
  if (actorCmp !== 0) {
    return actorCmp;
  }

  return compareStrings(a.fieldId, b.fieldId);
};

const clampCoordinate = (value: number, min: number, max: number): number => {
  const clamped = Math.min(max, Math.max(min, value));
  return Number(clamped.toFixed(6));
};

const validateFieldBounds = (field: {
  fieldId: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  lamportClock: number;
}): { ok: true } | { ok: false; code: 'INVALID_BOUNDING_BOX' | 'INVALID_CLOCK'; message: string } => {
  if (!Number.isInteger(field.lamportClock) || field.lamportClock < 0) {
    return {
      ok: false,
      code: 'INVALID_CLOCK',
      message: `Field "${field.fieldId}" has invalid lamportClock ${field.lamportClock}`,
    };
  }

  if (!Number.isInteger(field.page) || field.page < 1) {
    return {
      ok: false,
      code: 'INVALID_BOUNDING_BOX',
      message: `Field "${field.fieldId}" must specify an integer page >= 1`,
    };
  }

  const inUnitInterval = (val: number): boolean => {
    return Number.isFinite(val) && val >= 0 && val <= 1;
  };

  if (
    !inUnitInterval(field.x) ||
    !inUnitInterval(field.y) ||
    !inUnitInterval(field.width) ||
    !inUnitInterval(field.height) ||
    field.width <= 0 ||
    field.height <= 0
  ) {
    return {
      ok: false,
      code: 'INVALID_BOUNDING_BOX',
      message: `Field "${field.fieldId}" bounding box must have x,y in [0,1] and width,height in (0,1]`,
    };
  }

  return { ok: true };
};

const mergeVectorClocks = (
  base: Record<string, number>,
  incoming?: Record<string, number>,
  actorId?: string,
  lamportClock?: number,
): Record<string, number> => {
  const merged: Record<string, number> = { ...base };

  if (incoming) {
    for (const [actor, clock] of Object.entries(incoming)) {
      if (Number.isInteger(clock) && clock >= 0) {
        merged[actor] = Math.max(merged[actor] ?? 0, clock);
      }
    }
  }

  if (actorId && lamportClock !== undefined) {
    merged[actorId] = Math.max(merged[actorId] ?? 0, lamportClock);
  }

  const sorted: Record<string, number> = {};
  for (const key of Object.keys(merged).sort(compareStrings)) {
    const val = merged[key];
    if (val !== undefined) {
      sorted[key] = val;
    }
  }

  return sorted;
};

export const proposeAutoFieldsFromOcrTokens = (
  tokens: readonly F03OcrToken[],
  options?: {
    minConfidence?: number;
    actorId?: string;
    baseLamportClock?: number;
    hints?: Suggestion[];
  },
): ProposedAutoField[] => {
  const minConfidence = options?.minConfidence ?? 0.5;
  const actorId = options?.actorId ?? 'ocr-heuristic-engine';
  const baseClock = options?.baseLamportClock ?? 1;

  const hints = new Map(options?.hints?.map((h) => [tokens[h.index], h]));
  const sortedTokens = [...tokens].sort((a, b) => {
    if (a.page !== b.page) {
      return a.page - b.page;
    }
    if (a.y !== b.y) {
      return a.y - b.y;
    }
    if (a.x !== b.x) {
      return a.x - b.x;
    }
    return compareStrings(a.text, b.text);
  });

  const proposals: ProposedAutoField[] = [];
  const seenAnchorKeys = new Set<string>();

  for (const token of sortedTokens) {
    const normalizedText = token.text.trim();
    if (normalizedText.length === 0) {
      continue;
    }

    const hint = hints.get(token);
    const matchedRule = OCR_ANCHOR_RULES.find((rule) =>
      hint ? rule.fieldType === hint.fieldType : rule.pattern.test(normalizedText),
    );
    if (!matchedRule) {
      continue;
    }

    const ocrConf = token.confidence ?? 0.9;
    const exactBonus = matchedRule.exactPattern.test(normalizedText) ? 0.04 : 0;
    const calibratedConfidence =
      hint?.confidence ??
      Number(Math.min(0.99, Math.max(0.05, ocrConf * matchedRule.baseWeight + exactBonus)).toFixed(4));

    if (calibratedConfidence < minConfidence) {
      continue;
    }

    const proposedWidth = clampCoordinate(Math.max(token.width, matchedRule.defaultWidth), 0.02, 1);
    const proposedHeight = clampCoordinate(Math.max(token.height, matchedRule.defaultHeight), 0.02, 1);
    const preferredRightX = token.x + token.width + 0.01;
    const fitsRight = preferredRightX + proposedWidth <= 1;
    const proposedX = fitsRight
      ? clampCoordinate(preferredRightX, 0, 1 - proposedWidth)
      : clampCoordinate(token.x, 0, 1 - proposedWidth);
    const proposedY = fitsRight
      ? clampCoordinate(token.y, 0, 1 - proposedHeight)
      : clampCoordinate(token.y + token.height + 0.008, 0, 1 - proposedHeight);

    const gridX = Math.round(proposedX * 20);
    const gridY = Math.round(proposedY * 20);
    const dedupeKey = `${matchedRule.fieldType}:${token.page}:${gridX}:${gridY}`;
    if (seenAnchorKeys.has(dedupeKey)) {
      continue;
    }
    seenAnchorKeys.add(dedupeKey);

    const digest = sha256Hex(
      canonicalJson({
        fieldType: matchedRule.fieldType,
        page: token.page,
        x: proposedX,
        y: proposedY,
        text: normalizedText.toLowerCase(),
      }),
    );

    const fieldId = `fld_${matchedRule.fieldType.toLowerCase()}_${digest.slice(0, 12)}`;
    const lamportClock = baseClock + proposals.length;

    proposals.push({
      fieldId,
      fieldType: matchedRule.fieldType,
      recipientRole: 'SIGNER_1',
      page: token.page,
      x: proposedX,
      y: proposedY,
      width: proposedWidth,
      height: proposedHeight,
      confidence: calibratedConfidence,
      lamportClock,
      actorId,
      vectorClock: { [actorId]: lamportClock },
      label: matchedRule.label,
      sourceAnchorText: normalizedText,
      operation: 'UPSERT',
    });
  }

  return proposals.sort(compareFieldOrder);
};

export const reconcileFieldDeltas = (
  existingFields: readonly PlacedField[],
  incomingDeltas: readonly FieldDeltaRecord[],
  options?: {
    existingDeletedFieldIds?: readonly string[];
    existingDeletions?: readonly FieldDeletion[];
    existingMaxLamportClock?: number;
    existingVectorClock?: Record<string, number>;
  },
): ReconcileFieldDeltasResult => {
  const stateByFieldId = new Map<string, PlacedField>();
  const removed = new Map<string, FieldDeletion>();
  let maxLamportClock = options?.existingMaxLamportClock ?? 0;
  for (const deletion of options?.existingDeletions ?? []) {
    removed.set(deletion.fieldId, deletion);
    maxLamportClock = Math.max(maxLamportClock, deletion.lamportClock);
  }
  // Older snapshots stored only the deleted IDs. Require an edit beyond
  // their last known clock before allowing any such field to reappear.
  for (const fieldId of options?.existingDeletedFieldIds ?? []) {
    if (!removed.has(fieldId)) {
      removed.set(fieldId, { fieldId, lamportClock: maxLamportClock, actorId: '' });
    }
  }

  let globalVectorClock: Record<string, number> = mergeVectorClocks(options?.existingVectorClock ?? {});

  for (const field of existingFields) {
    const check = validateFieldBounds(field);
    if (!check.ok) {
      return check;
    }

    const normalizedClock = mergeVectorClocks(field.vectorClock, undefined, field.actorId, field.lamportClock);
    const normalizedField: PlacedField = {
      ...field,
      vectorClock: normalizedClock,
    };

    const prev = stateByFieldId.get(field.fieldId);
    if (!removed.has(field.fieldId) && (!prev || compareFieldOrder(prev, normalizedField) <= 0)) {
      stateByFieldId.set(field.fieldId, normalizedField);
    }

    maxLamportClock = Math.max(maxLamportClock, normalizedField.lamportClock);
    globalVectorClock = mergeVectorClocks(
      globalVectorClock,
      normalizedField.vectorClock,
      normalizedField.actorId,
      normalizedField.lamportClock,
    );
  }

  const orderedDeltas = [...incomingDeltas].sort(compareFieldOrder);

  let appliedDeltaCount = 0;
  let ignoredStaleDeltaCount = 0;

  for (const delta of orderedDeltas) {
    const check = validateFieldBounds(delta);
    if (!check.ok) {
      return check;
    }

    const deltaClock = mergeVectorClocks(delta.vectorClock, undefined, delta.actorId, delta.lamportClock);
    const candidateField: PlacedField = {
      fieldId: delta.fieldId,
      fieldType: delta.fieldType,
      recipientRole: delta.recipientRole,
      page: delta.page,
      x: Number(delta.x.toFixed(6)),
      y: Number(delta.y.toFixed(6)),
      width: Number(delta.width.toFixed(6)),
      height: Number(delta.height.toFixed(6)),
      confidence: Number(delta.confidence.toFixed(4)),
      lamportClock: delta.lamportClock,
      actorId: delta.actorId,
      vectorClock: deltaClock,
      ...(delta.label !== undefined ? { label: delta.label } : {}),
    };

    maxLamportClock = Math.max(maxLamportClock, candidateField.lamportClock);
    globalVectorClock = mergeVectorClocks(
      globalVectorClock,
      candidateField.vectorClock,
      candidateField.actorId,
      candidateField.lamportClock,
    );

    const current = stateByFieldId.get(delta.fieldId);
    const deletion = removed.get(delta.fieldId);
    if (
      deletion &&
      (deletion.actorId
        ? compareFieldOrder(deletion, candidateField) >= 0
        : deletion.lamportClock >= candidateField.lamportClock)
    ) {
      ignoredStaleDeltaCount += 1;
      continue;
    }

    if (current) {
      const order = compareFieldOrder(current, candidateField);
      // Concurrent tabs can produce two different edits with the same actor
      // and clock. Choose one canonical value independent of arrival order.
      if (
        order > 0 ||
        (order === 0 &&
          delta.operation === 'UPSERT' &&
          compareStrings(canonicalJson(current), canonicalJson(candidateField)) >= 0)
      ) {
        ignoredStaleDeltaCount += 1;
        continue;
      }
    }

    if (delta.operation === 'DELETE') {
      const { fieldId, actorId, lamportClock } = candidateField;
      stateByFieldId.delete(fieldId);
      removed.set(fieldId, { fieldId, actorId, lamportClock });
    } else {
      stateByFieldId.set(delta.fieldId, candidateField);
      removed.delete(delta.fieldId);
    }
    appliedDeltaCount += 1;
  }

  const compactedFields = [...stateByFieldId.values()].sort(compareFieldOrder);
  const deletions = [...removed.values()].sort((a, b) => compareStrings(a.fieldId, b.fieldId));
  const deletedFieldIds = deletions.map(({ fieldId }) => fieldId);

  const snapshotChecksum = sha256Hex(
    canonicalJson({
      fields: compactedFields,
      deletedFieldIds,
      ...(deletions.length ? { deletions } : {}),
      maxLamportClock,
      vectorClock: globalVectorClock,
    }),
  );

  return {
    ok: true,
    fields: compactedFields,
    deletedFieldIds,
    deletions,
    maxLamportClock,
    vectorClock: globalVectorClock,
    appliedDeltaCount,
    ignoredStaleDeltaCount,
    snapshotChecksum,
  };
};

const normalizeDeltaInput = (delta: F03FieldDeltaInput, defaultActorId: string): FieldDeltaRecord => {
  const actorId = defaultActorId;
  return {
    fieldId: delta.fieldId,
    fieldType: delta.fieldType,
    recipientRole: delta.recipientRole,
    page: delta.page,
    x: delta.x,
    y: delta.y,
    width: delta.width,
    height: delta.height,
    confidence: delta.confidence,
    lamportClock: delta.lamportClock,
    actorId,
    vectorClock: mergeVectorClocks({}, undefined, actorId, delta.lamportClock),
    operation: delta.operation,
    ...(delta.label !== undefined ? { label: delta.label } : {}),
  };
};

const extractStoredPayload = (rawPayload: unknown): F03StoredPayload => {
  const record = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as Partial<F03StoredPayload>;
  return {
    documentId: typeof record.documentId === 'string' ? record.documentId : 'unknown',
    ...(typeof record.documentName === 'string' ? { documentName: record.documentName } : {}),
    mode: record.mode === 'HYBRID' ? 'HYBRID' : 'HEURISTIC_OCR',
    minConfidence: typeof record.minConfidence === 'number' ? record.minConfidence : 0.5,
    fields: Array.isArray(record.fields) ? (record.fields as PlacedField[]) : [],
    deletedFieldIds: Array.isArray(record.deletedFieldIds) ? (record.deletedFieldIds as string[]) : [],
    deletions: Array.isArray(record.deletions) ? record.deletions : [],
    maxLamportClock: typeof record.maxLamportClock === 'number' ? record.maxLamportClock : 0,
    vectorClock:
      record.vectorClock && typeof record.vectorClock === 'object'
        ? (record.vectorClock as Record<string, number>)
        : {},
    snapshotChecksum: typeof record.snapshotChecksum === 'string' ? record.snapshotChecksum : '',
    ocrProposalsCount: typeof record.ocrProposalsCount === 'number' ? record.ocrProposalsCount : 0,
    auditChain: Array.isArray(record.auditChain) ? (record.auditChain as AuditTransition[]) : [],
    ...(record.metadata && typeof record.metadata === 'object' ? { metadata: record.metadata } : {}),
  };
};

export const createF03AutoFieldsService = (deps: {
  provider?: PlacementProvider;
  repository: FeatureStateRepository;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const checkTenantGuards = (tenantId: string, startMark: number): F03ServiceError | null => {
    const rateCheck = resilience.consumeRateLimit(tenantId);
    if (!rateCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Tenant rate limit exceeded for R33-F03 auto-field placement',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (resilience.isTenantDegraded(tenantId)) {
      return {
        ok: false,
        status: 503,
        code: 'TENANT_CIRCUIT_OPEN',
        message: 'Tenant circuit breaker is open due to recent failures',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return null;
  };

  const createPlacement = async (
    principal: ProdPrincipal,
    rawInput: unknown,
    idempotencyKey: string,
  ): Promise<F03CreateOutcome> => {
    const startMark = performance.now();
    const guardError = checkTenantGuards(principal.tenantId, startMark);
    if (guardError) {
      return guardError;
    }

    const trimmedKey = idempotencyKey.trim();
    if (trimmedKey.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_IDEMPOTENCY_KEY',
        message: 'A non-empty Idempotency-Key is required',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const parsed = f03CreateSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid R33-F03 auto-field placement payload',
        details: parsed.error.flatten(),
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const input = parsed.data;
    const hints =
      input.mode === 'HYBRID' && input.ocrTokens.length && deps.provider
        ? await deps.provider
            .suggest({
              tenantId: principal.tenantId,
              actorId: principal.actorId,
              documentId: input.documentId,
              idempotencyKey: trimmedKey,
              tokens: input.ocrTokens,
            })
            .catch(() => undefined)
        : undefined;
    const ocrProposals = proposeAutoFieldsFromOcrTokens(input.ocrTokens, { hints, minConfidence: input.minConfidence });

    const incomingDeltas: FieldDeltaRecord[] = [
      ...ocrProposals,
      ...input.initialDeltas.map((delta) => normalizeDeltaInput(delta, principal.actorId)),
    ];

    const reconciled = reconcileFieldDeltas([], incomingDeltas);
    if (!reconciled.ok) {
      return {
        ok: false,
        status: 400,
        code: reconciled.code,
        message: reconciled.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const auditChain = appendAuditTransition([], {
      fromStatus: 'NONE',
      toStatus: 'PROPOSED',
      actorId: principal.actorId,
      payloadHash: reconciled.snapshotChecksum,
    });

    const latestAudit = auditChain[auditChain.length - 1];
    const auditChecksum = latestAudit?.auditChecksum ?? reconciled.snapshotChecksum;

    const payloadJson: F03StoredPayload = {
      documentId: input.documentId,
      ...(input.documentName !== undefined ? { documentName: input.documentName } : {}),
      mode: input.mode,
      minConfidence: input.minConfidence,
      fields: reconciled.fields,
      deletedFieldIds: reconciled.deletedFieldIds,
      deletions: reconciled.deletions,
      maxLamportClock: reconciled.maxLamportClock,
      vectorClock: reconciled.vectorClock,
      snapshotChecksum: reconciled.snapshotChecksum,
      ocrProposalsCount: ocrProposals.length,
      auditChain,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };

    const requestHash = computePayloadHash(input);
    const unitsConsumed = Math.max(1, input.ocrTokens.length + input.initialDeltas.length);

    let persisted: Awaited<ReturnType<FeatureStateRepository['createIdempotentWithLedger']>>;
    try {
      persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey: trimmedKey,
        requestHash,
        status: 'PROPOSED',
        payloadJson,
        auditChecksum,
        unitsConsumed,
      });
      resilience.recordTenantSuccess(principal.tenantId);
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false,
        status: 503,
        code: 'PERSISTENCE_UNAVAILABLE',
        message: error instanceof Error ? error.message : 'Failed to persist auto-field placement',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (persisted.outcome === 'CONFLICT') {
      return {
        ok: false,
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'Idempotency key already used with a different request payload',
        existingId: persisted.existingRecord.id,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const record = persisted.record;
    const stored = extractStoredPayload(record.payload_json);
    const cloudEvent = createCloudEvent({
      type: F03_CLOUD_EVENT_TYPE,
      source: F03_EVENT_SOURCE,
      subject: record.id,
      data: {
        action: persisted.outcome === 'CREATED' ? 'CREATED' : 'REPLAYED',
        featureCode: F03_FEATURE_CODE,
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        resourceId: record.id,
        documentId: stored.documentId,
        version: record.version,
        status: record.status,
        fieldCount: stored.fields.length,
        ocrProposalsCount: stored.ocrProposalsCount,
        snapshotChecksum: stored.snapshotChecksum,
        auditChecksum: record.audit_checksum,
      },
    });

    return {
      ok: true,
      status: persisted.outcome === 'CREATED' ? 201 : 200,
      outcome: persisted.outcome,
      record,
      cloudEvent,
      sseFrame: formatCloudEventSse(cloudEvent),
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const getPlacement = async (principal: ProdPrincipal, id: string): Promise<F03GetOutcome> => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);

    if (!record) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: `Auto-field placement "${id}" not found for tenant`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const stored = extractStoredPayload(record.payload_json);
    const cloudEvent = createCloudEvent({
      type: F03_CLOUD_EVENT_TYPE,
      source: F03_EVENT_SOURCE,
      subject: record.id,
      data: {
        action: 'SNAPSHOT',
        featureCode: F03_FEATURE_CODE,
        tenantId: principal.tenantId,
        resourceId: record.id,
        documentId: stored.documentId,
        version: record.version,
        status: record.status,
        fieldCount: stored.fields.length,
        snapshotChecksum: stored.snapshotChecksum,
        auditChecksum: record.audit_checksum,
      },
    });

    return {
      ok: true,
      status: 200,
      record,
      cloudEvent,
      sseFrame: formatCloudEventSse(cloudEvent),
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const listPlacements = async (principal: ProdPrincipal, limit = 50): Promise<F03ListOutcome> => {
    const startMark = performance.now();
    const items = await deps.repository.listByTenant(principal.tenantId, limit);

    return {
      ok: true,
      status: 200,
      items,
      count: items.length,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const reconcileUpdate = async (
    principal: ProdPrincipal,
    id: string,
    rawInput: unknown,
  ): Promise<F03UpdateOutcome> => {
    const startMark = performance.now();
    const guardError = checkTenantGuards(principal.tenantId, startMark);
    if (guardError) {
      return guardError;
    }

    const parsed = f03UpdateSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid R33-F03 delta reconciliation payload',
        details: parsed.error.flatten(),
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const existing = await deps.repository.findByIdForTenant(principal.tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: `Auto-field placement "${id}" not found for tenant`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    // Build a delta only from the version the writer observed. A future
    // version could otherwise become current between this read and the CAS,
    // letting a stale snapshot overwrite a concurrent commit.
    if (existing.version !== parsed.data.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: 'VERSION_CONFLICT',
        message: `Optimistic lock failed for expectedVersion ${parsed.data.expectedVersion}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const existingPayload = extractStoredPayload(existing.payload_json);
    const incomingDeltas = parsed.data.deltas.map((delta) => normalizeDeltaInput(delta, principal.actorId));

    const reconciled = reconcileFieldDeltas(existingPayload.fields, incomingDeltas, {
      existingDeletedFieldIds: existingPayload.deletedFieldIds,
      existingDeletions: existingPayload.deletions,
      existingMaxLamportClock: existingPayload.maxLamportClock,
      existingVectorClock: existingPayload.vectorClock,
    });

    if (!reconciled.ok) {
      return {
        ok: false,
        status: 400,
        code: reconciled.code,
        message: reconciled.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const nextStatus = parsed.data.status ?? existing.status;
    const nextAuditChain = appendAuditTransition(existingPayload.auditChain, {
      fromStatus: existing.status,
      toStatus: nextStatus,
      actorId: principal.actorId,
      payloadHash: reconciled.snapshotChecksum,
    });

    const latestAudit = nextAuditChain[nextAuditChain.length - 1];
    const nextAuditChecksum = latestAudit?.auditChecksum ?? reconciled.snapshotChecksum;

    const nextPayload: F03StoredPayload = {
      ...existingPayload,
      fields: reconciled.fields,
      deletedFieldIds: reconciled.deletedFieldIds,
      deletions: reconciled.deletions,
      maxLamportClock: reconciled.maxLamportClock,
      vectorClock: reconciled.vectorClock,
      snapshotChecksum: reconciled.snapshotChecksum,
      auditChain: nextAuditChain,
    };

    let updated: Awaited<ReturnType<FeatureStateRepository['updateWithOptimisticLock']>>;
    try {
      updated = await deps.repository.updateWithOptimisticLock({
        tenantId: principal.tenantId,
        id,
        expectedVersion: existing.version,
        observedPlacement: existing,
        status: nextStatus,
        payloadJson: nextPayload,
        auditChecksum: nextAuditChecksum,
      });
      resilience.recordTenantSuccess(principal.tenantId);
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false,
        status: 503,
        code: 'PERSISTENCE_UNAVAILABLE',
        message: error instanceof Error ? error.message : 'Failed to update auto-field placement',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (!updated.ok) {
      if (updated.reason === 'NOT_FOUND') {
        return {
          ok: false,
          status: 404,
          code: 'NOT_FOUND',
          message: `Auto-field placement "${id}" not found for tenant`,
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      return {
        ok: false,
        status: 409,
        code: 'VERSION_CONFLICT',
        message: `Optimistic lock failed for expectedVersion ${parsed.data.expectedVersion}`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const cloudEvent = createCloudEvent({
      type: F03_CLOUD_EVENT_TYPE,
      source: F03_EVENT_SOURCE,
      subject: updated.record.id,
      data: {
        action: 'RECONCILED',
        featureCode: F03_FEATURE_CODE,
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        resourceId: updated.record.id,
        documentId: nextPayload.documentId,
        version: updated.record.version,
        status: updated.record.status,
        fieldCount: reconciled.fields.length,
        appliedDeltaCount: reconciled.appliedDeltaCount,
        ignoredStaleDeltaCount: reconciled.ignoredStaleDeltaCount,
        maxLamportClock: reconciled.maxLamportClock,
        snapshotChecksum: reconciled.snapshotChecksum,
        auditChecksum: updated.record.audit_checksum,
      },
    });

    return {
      ok: true,
      status: 200,
      record: updated.record,
      reconciliation: reconciled,
      cloudEvent,
      sseFrame: formatCloudEventSse(cloudEvent),
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const deletePlacement = async (principal: ProdPrincipal, id: string): Promise<F03DeleteOutcome> => {
    const startMark = performance.now();
    const guardError = checkTenantGuards(principal.tenantId, startMark);
    if (guardError) {
      return guardError;
    }

    let result: { deleted: boolean };
    try {
      result = await deps.repository.softDeletePreservingLedger({
        tenantId: principal.tenantId,
        id,
      });
      resilience.recordTenantSuccess(principal.tenantId);
    } catch (error) {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false,
        status: 503,
        code: 'PERSISTENCE_UNAVAILABLE',
        message: error instanceof Error ? error.message : 'Failed to soft-delete auto-field placement',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (!result.deleted) {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: `Auto-field placement "${id}" not found for tenant`,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const cloudEvent = createCloudEvent({
      type: F03_CLOUD_EVENT_TYPE,
      source: F03_EVENT_SOURCE,
      subject: id,
      data: {
        action: 'SOFT_DELETED',
        featureCode: F03_FEATURE_CODE,
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        resourceId: id,
        status: 'DELETED',
      },
    });

    return {
      ok: true,
      status: 200,
      deleted: true,
      id,
      cloudEvent,
      sseFrame: formatCloudEventSse(cloudEvent),
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  return {
    createPlacement,
    getPlacement,
    listPlacements,
    reconcileUpdate,
    deletePlacement,
  };
};

export type F03AutoFieldsService = ReturnType<typeof createF03AutoFieldsService>;
