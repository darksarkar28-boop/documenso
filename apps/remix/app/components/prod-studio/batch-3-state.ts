export type Batch3FeatureId = 'R33-F11' | 'R33-F12' | 'R33-F13' | 'R33-F14' | 'R33-F15';

export type Batch3FeatureMetadata = {
  readonly id: Batch3FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_3_FEATURES: readonly Batch3FeatureMetadata[] = [
  {
    id: 'R33-F11',
    name: 'Telemetry, Error & Usage Metering SLOs',
    summary: 'OpenTelemetry error budgets, latency SLO tracking, and billable tenant usage metering hooks.',
    apiPath: '/api/v2/documenso/telemetry-slo',
    aliasPath: '/api/v2/documenso/r07-telemetry-error-usage-metering-hook',
    defaultCreatePayload: {
      serviceName: 'documenso-signing-api',
      sloTargetPercent: 99.95,
      windowMinutes: 60,
      errorBudgetRemainingPercent: 94.2,
      usageMetric: 'envelopes_signed',
      usageQuantity: 1250,
      traceSampleRate: 0.25,
    },
    defaultUpdatePatch: {
      status: 'SLO_HEALTHY',
      errorBudgetRemainingPercent: 95.1,
      checkpointNote: 'Verified telemetry export and usage metering rollup',
    },
  },
  {
    id: 'R33-F12',
    name: 'Typed MCP Server & Tool Schema Contract',
    summary: 'Model Context Protocol gateway exposing strictly typed signing tool schemas with runtime validation.',
    apiPath: '/api/v2/documenso/mcp-gateway',
    aliasPath: '/api/v2/documenso/typed-mcp-server-tool-schema-contract',
    defaultCreatePayload: {
      serverName: 'documenso-mcp-v2',
      protocolVersion: '2025-03-26',
      toolName: 'envelope.create_and_send',
      schemaVersion: '1.2.0',
      strictSchemaValidation: true,
      allowedScopes: ['envelopes:read', 'envelopes:write'],
      maxConcurrentInvocations: 16,
    },
    defaultUpdatePatch: {
      status: 'PUBLISHED',
      schemaVersion: '1.2.1',
      contractNote: 'Verified JSON Schema contract compatibility across MCP clients',
    },
  },
  {
    id: 'R33-F13',
    name: 'CloudEvents Durable Workflow Bridge',
    summary: 'CNCF CloudEvents 1.0 ingestion and durable workflow bridge with replayable delivery checkpoints.',
    apiPath: '/api/v2/documenso/cloudevents-bridge',
    aliasPath: '/api/v2/documenso/r03-cloudevents-durable-workflow-bridge',
    defaultCreatePayload: {
      specVersion: '1.0',
      eventType: 'com.documenso.envelope.completed',
      source: '/documenso/prod/envelopes',
      workflowQueue: 'durable-signing-settlement',
      maxRetryAttempts: 5,
      deadLetterTopic: 'dlq.documenso.cloudevents',
      orderedDelivery: true,
    },
    defaultUpdatePatch: {
      status: 'BRIDGE_ACTIVE',
      checkpointNote: 'Confirmed durable workflow handoff and CloudEvents delivery ack',
    },
  },
  {
    id: 'R33-F14',
    name: 'Hybrid Lexical & Vector Search Adapter',
    summary: 'Reciprocal-rank fused BM25 lexical and dense vector search across tenant-scoped document clauses.',
    apiPath: '/api/v2/documenso/hybrid-search',
    aliasPath: '/api/v2/documenso/r24-hybrid-lexical-vector-search-adapter',
    defaultCreatePayload: {
      indexName: 'documenso-clauses-v2',
      queryText: 'indemnification liability cap mutual',
      lexicalWeight: 0.45,
      vectorWeight: 0.55,
      embeddingModel: 'text-embedding-004',
      topK: 10,
      enforceTenantFilter: true,
    },
    defaultUpdatePatch: {
      status: 'INDEX_SYNCED',
      topK: 15,
      tuningNote: 'Calibrated reciprocal rank fusion weights for clause recall',
    },
  },
  {
    id: 'R33-F15',
    name: 'Automated Contract, Load & Regression CI Suite',
    summary: 'Release-gating contract assertions, k6 load profiles, and regression baselines for production deploys.',
    apiPath: '/api/v2/documenso/ci-quality-suite',
    aliasPath: '/api/v2/documenso/automated-contract-load-regression-ci-suite',
    defaultCreatePayload: {
      suiteName: 'prod-release-gate-v3',
      gitRef: 'refs/heads/main',
      contractTestsPassed: true,
      loadTargetRps: 250,
      p95LatencyThresholdMs: 180,
      regressionBaselineId: 'base_2026_12_18',
      blockOnRegression: true,
    },
    defaultUpdatePatch: {
      status: 'GATE_PASSED',
      observedP95LatencyMs: 142,
      verificationNote: 'Contract, load, and regression gates passed for release candidate',
    },
  },
];

export type Batch3HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch3RequestOptions = {
  readonly method: Batch3HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch3Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch3UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch3Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch3Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch3Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch3Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch3Record[];
      readonly message: string;
    };

export type ParseBatch3ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch3Record | null {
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

export function generateIdempotencyKey(featureId: Batch3FeatureId): string {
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

export function buildBatch3RequestInit(options: Batch3RequestOptions): RequestInit {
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

export function parseBatch3UiState(input: ParseBatch3ResponseInput): Batch3UiState {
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

  const normalizedRecords: Batch3Record[] = [];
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
