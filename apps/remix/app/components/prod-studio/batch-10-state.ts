export type Batch10FeatureId = 'R33-F46' | 'R33-F47' | 'R33-F48' | 'R33-F49' | 'R33-F50';

export type Batch10FeatureMetadata = {
  readonly id: Batch10FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_10_FEATURES: readonly Batch10FeatureMetadata[] = [
  {
    id: 'R33-F46',
    name: 'R11 Pre-Sign CRDT Clause Redlining',
    summary:
      'Conflict-free collaborative clause redlining with revision snapshots, attribution logs, and pre-sign freeze locks.',
    apiPath: '/api/v2/documenso/crdt-redlining',
    aliasPath: '/api/v2/documenso/r11-pre-sign-crdt-clause-redlining',
    defaultCreatePayload: {
      sessionName: 'r11-crdt-redline-session-v1',
      crdtEngine: 'yjs-state-vector-v2',
      freezeBeforeSigning: true,
      requireAuthorAttribution: true,
      allowedOperations: ['insert', 'delete', 'suggest', 'comment', 'resolve'],
      maxConcurrentEditors: 25,
      snapshotIntervalSeconds: 30,
    },
    defaultUpdatePatch: {
      status: 'REDLINE_LOCKED',
      freezeBeforeSigning: true,
      redlineNote: 'Verified CRDT state vector convergence and locked final clause text for signing',
    },
  },
  {
    id: 'R33-F47',
    name: 'AI Contract Playbook & Risk Copilot',
    summary:
      'Automated contract playbook matching, deviation scoring, fallback clause suggestions, and reviewer escalation gates.',
    apiPath: '/api/v2/documenso/playbook-risk-copilot',
    aliasPath: '/api/v2/documenso/ai-contract-playbook-risk-copilot',
    defaultCreatePayload: {
      playbookName: 'enterprise-msa-risk-playbook-2026',
      riskModel: 'clause-deviation-v3',
      autoFlagSeverityThreshold: 'MEDIUM',
      includeFallbackClauses: true,
      requireHumanApprovalOnHighRisk: true,
      categories: ['indemnification', 'liability_cap', 'data_privacy', 'termination'],
      maxClauseTokens: 4096,
    },
    defaultUpdatePatch: {
      status: 'PLAYBOOK_CALIBRATED',
      requireHumanApprovalOnHighRisk: true,
      copilotNote: 'Calibrated risk severity thresholds and validated fallback clause citations',
    },
  },
  {
    id: 'R33-F48',
    name: 'R34 OCR Scanned Field Auto-Placement',
    summary:
      'OCR-assisted anchor detection and confidence-scored auto-placement for signature, date, and text fields on scanned PDFs.',
    apiPath: '/api/v2/documenso/ocr-field-auto-placement',
    aliasPath: '/api/v2/documenso/r34-ocr-scanned-field-auto-placement',
    defaultCreatePayload: {
      pipelineName: 'r34-ocr-auto-place-v1',
      ocrEngine: 'layout-ocr-v2',
      minConfidenceScore: 0.85,
      supportedFieldTypes: ['signature', 'initials', 'date', 'text', 'checkbox'],
      deskewPages: true,
      requireManualReviewBelowThreshold: true,
      maxPagesPerJob: 200,
    },
    defaultUpdatePatch: {
      status: 'PLACEMENT_VERIFIED',
      requireManualReviewBelowThreshold: true,
      ocrNote: 'Validated anchor bounding boxes and confidence threshold gating on scanned packet',
    },
  },
  {
    id: 'R33-F49',
    name: 'Completed-Only Embedded Signing SDK',
    summary:
      'Hardened embedded signing SDK sessions with origin allowlists, signed tokens, and completed-only document download guards.',
    apiPath: '/api/v2/documenso/embedded-signing-sdk',
    aliasPath: '/api/v2/documenso/completed-only-embedded-signing-sdk',
    defaultCreatePayload: {
      sdkProfileName: 'embedded-signing-completed-only-v1',
      sdkVersion: '2.4.0',
      completedOnlyDownloadGuard: true,
      allowedParentOrigins: ['https://app.example.com'],
      sessionTtlSeconds: 900,
      requireSignedFrameToken: true,
      emitPostMessageEvents: true,
    },
    defaultUpdatePatch: {
      status: 'SDK_VERIFIED',
      completedOnlyDownloadGuard: true,
      sdkNote: 'Confirmed parent origin allowlist enforcement and completed-only artifact gating',
    },
  },
  {
    id: 'R33-F50',
    name: 'Conditional Logic & Calculated CLM',
    summary:
      'Dynamic field visibility rules, deterministic calculated formulas, and CLM workflow triggers across envelope lifecycles.',
    apiPath: '/api/v2/documenso/conditional-logic-clm',
    aliasPath: '/api/v2/documenso/conditional-logic-calculated-clm',
    defaultCreatePayload: {
      ruleSetName: 'clm-conditional-calc-v1',
      expressionEngine: 'safe-ast-v2',
      maxNestingDepth: 6,
      allowCalculatedRollups: true,
      strictTypeChecking: true,
      triggerOnFieldChange: true,
      auditFormulaEvaluations: true,
    },
    defaultUpdatePatch: {
      status: 'RULESET_ACTIVE',
      auditFormulaEvaluations: true,
      clmNote: 'Verified deterministic AST evaluation, cycle detection, and audit trail logging',
    },
  },
];

export type Batch10HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch10RequestOptions = {
  readonly method: Batch10HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch10Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch10UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch10Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch10Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch10Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch10Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch10Record[];
      readonly message: string;
    };

export type ParseBatch10ResponseInput = {
  readonly isLoading?: boolean;
  readonly httpStatus?: number;
  readonly body?: unknown;
  readonly networkError?: string | null;
};

export type MutationFeedback = {
  readonly tone: 'success' | 'error' | 'degraded';
  readonly message: string;
};

export type EditingTarget = {
  readonly id: string;
  readonly expectedVersion: number;
  readonly patchText: string;
};

export const SECONDARY_BUTTON_CLASS = [
  'rounded-md border border-border bg-background px-3 py-1.5',
  'text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50',
].join(' ');

export const PRIMARY_BUTTON_CLASS = [
  'rounded-md bg-primary px-4 py-1.5 text-sm font-medium',
  'text-primary-foreground hover:opacity-90 disabled:opacity-50',
].join(' ');

export const ROW_UPDATE_BUTTON_CLASS = [
  'rounded border border-border px-2.5 py-1 text-xs font-medium',
  'text-foreground hover:bg-muted disabled:opacity-50',
].join(' ');

export const ROW_DELETE_BUTTON_CLASS = [
  'rounded border border-destructive/40 px-2.5 py-1 text-xs font-medium',
  'text-destructive hover:bg-destructive/10 disabled:opacity-50',
].join(' ');

export const DEGRADED_BANNER_CLASS = [
  'flex flex-col gap-2 rounded-md border border-amber-500/50',
  'bg-amber-500/10 p-4 text-sm text-amber-900 dark:text-amber-200',
].join(' ');

export const ERROR_BANNER_CLASS = [
  'flex flex-col gap-2 rounded-md border border-destructive/50',
  'bg-destructive/10 p-4 text-sm text-destructive',
].join(' ');

export const LOADING_BOX_CLASS = [
  'flex items-center justify-center rounded-md border border-dashed',
  'border-border py-10 text-sm text-muted-foreground',
].join(' ');

export function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringField(record: Record<string, unknown>, keys: readonly string[], fallback: string): string {
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return fallback;
}

function readNumberField(record: Record<string, unknown>, keys: readonly string[], fallback: number): number {
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

export function extractMessageFromBody(body: unknown): string | undefined {
  if (!isRecordObject(body)) {
    return undefined;
  }
  const directMessage = readStringField(body, ['message', 'error', 'detail', 'reason'], '');
  if (directMessage.length > 0) {
    return directMessage;
  }
  if (isRecordObject(body.error)) {
    const nestedMessage = readStringField(body.error, ['message', 'detail', 'code'], '');
    if (nestedMessage.length > 0) {
      return nestedMessage;
    }
  }
  return undefined;
}

function normalizeRecord(raw: unknown, index: number): Batch10Record | null {
  if (!isRecordObject(raw)) {
    return null;
  }
  const id = readStringField(raw, ['id', 'recordId', '_id'], `record-${index + 1}`);
  const version = readNumberField(raw, ['version', 'lockVersion'], 1);
  const status = readStringField(raw, ['status', 'state'], 'active');
  const auditChecksum = readStringField(
    raw,
    ['auditChecksum', 'audit_checksum', 'checksum', 'integrityHash'],
    'unverified',
  );
  const updatedAt = readStringField(raw, ['updatedAt', 'updated_at'], '');
  const createdAt = readStringField(raw, ['createdAt', 'created_at'], '');
  const payload = isRecordObject(raw.payload) ? raw.payload : undefined;

  return {
    id,
    version,
    status,
    auditChecksum,
    updatedAt: updatedAt.length > 0 ? updatedAt : undefined,
    createdAt: createdAt.length > 0 ? createdAt : undefined,
    payload,
  };
}

function extractRawRecords(body: unknown): readonly unknown[] {
  if (Array.isArray(body)) {
    return body;
  }
  if (!isRecordObject(body)) {
    return [];
  }
  const collectionKeys = ['items', 'records', 'data', 'results'] as const;
  for (const key of collectionKeys) {
    const candidate = body[key];
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  if (isRecordObject(body.record)) {
    return [body.record];
  }
  if (isRecordObject(body.item)) {
    return [body.item];
  }
  if (typeof body.id === 'string' && body.id.length > 0) {
    return [body];
  }
  return [];
}

export function generateIdempotencyKey(featureId: Batch10FeatureId): string {
  const prefix = featureId.toLowerCase();
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${suffix}`;
}

export function truncateChecksum(checksum: string, maxLength = 14): string {
  if (checksum.length <= maxLength) {
    return checksum;
  }
  return `${checksum.slice(0, maxLength)}...`;
}

export function buildBatch10RequestInit(options: Batch10RequestOptions): RequestInit {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.apiKey !== undefined) {
    const trimmedKey = options.apiKey.trim();
    if (trimmedKey.length > 0) {
      headers['x-api-key'] = trimmedKey;
    }
  }

  if (options.idempotencyKey !== undefined) {
    const trimmedIdempotency = options.idempotencyKey.trim();
    if (trimmedIdempotency.length > 0) {
      headers['Idempotency-Key'] = trimmedIdempotency;
    }
  }

  const init: RequestInit = {
    method: options.method,
    credentials: 'include',
    headers,
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }

  return init;
}

export function parseBatch10UiState(input: ParseBatch10ResponseInput): Batch10UiState {
  if (input.isLoading === true) {
    return {
      kind: 'loading',
      records: [],
      message: 'Loading feature records...',
    };
  }

  if (typeof input.networkError === 'string' && input.networkError.trim().length > 0) {
    return {
      kind: 'error',
      records: [],
      message: input.networkError.trim(),
    };
  }

  if (input.httpStatus === 503) {
    const message =
      extractMessageFromBody(input.body) ??
      'Circuit breaker is open (HTTP 503). Upstream provider is temporarily degraded.';
    const retryAfterSeconds = isRecordObject(input.body)
      ? readNumberField(input.body, ['retryAfterSeconds', 'retry_after_seconds', 'retryAfter'], 0)
      : 0;

    return {
      kind: 'degraded',
      records: [],
      statusCode: 503,
      message,
      retryAfterSeconds: retryAfterSeconds > 0 ? retryAfterSeconds : undefined,
    };
  }

  if (input.httpStatus !== undefined && (input.httpStatus < 200 || input.httpStatus >= 300)) {
    const message = extractMessageFromBody(input.body) ?? `Request failed with HTTP ${input.httpStatus}.`;
    return {
      kind: 'error',
      records: [],
      statusCode: input.httpStatus,
      message,
    };
  }

  const normalizedRecords: Batch10Record[] = [];
  const rawItems = extractRawRecords(input.body);
  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const item = normalizeRecord(rawItems[idx], idx);
    if (item !== null) {
      normalizedRecords.push(item);
    }
  }

  if (normalizedRecords.length === 0) {
    return {
      kind: 'empty',
      records: [],
      message: 'No records exist for this feature yet. Create one below to get started.',
    };
  }

  const pluralSuffix = normalizedRecords.length === 1 ? '' : 's';
  return {
    kind: 'success',
    records: normalizedRecords,
    message: `Loaded ${normalizedRecords.length} record${pluralSuffix}.`,
  };
}

export async function readResponseJsonSafe(response: Response): Promise<unknown> {
  const rawText = await response.text();
  if (rawText.trim().length === 0) {
    return null;
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return { message: rawText };
  }
}
