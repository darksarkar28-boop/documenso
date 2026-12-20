export type Batch11FeatureId = 'R33-F51' | 'R33-F52' | 'R33-F53' | 'R33-F54' | 'R33-F55';

export type Batch11FeatureMetadata = {
  readonly id: Batch11FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_11_FEATURES: readonly Batch11FeatureMetadata[] = [
  {
    id: 'R33-F51',
    name: 'R26 CRM Deal-to-Signature Automation',
    summary:
      'Automated CRM stage-triggered envelope creation, bi-directional deal field mapping, and signed-status writeback hooks.',
    apiPath: '/api/v2/documenso/crm-deal-signature',
    aliasPath: '/api/v2/documenso/r26-crm-deal-to-signature-automation',
    defaultCreatePayload: {
      workflowName: 'r26-crm-deal-to-sign-v1',
      crmProvider: 'salesforce',
      triggerStage: 'Proposal_Approved',
      autoSendEnvelope: true,
      syncSignedStatusBack: true,
      fieldMappings: ['dealId', 'accountName', 'amountUsd', 'closeDate'],
      webhookRetryLimit: 5,
    },
    defaultUpdatePatch: {
      status: 'WORKFLOW_ACTIVE',
      syncSignedStatusBack: true,
      crmNote: 'Verified CRM deal stage webhook mapping and signed-envelope writeback contract',
    },
  },
  {
    id: 'R33-F52',
    name: 'R35 VDR Clickwrap NDA Unlock Gate',
    summary:
      'Virtual data room clickwrap NDA gating with signer verification, watermarked access grants, and automated expiration controls.',
    apiPath: '/api/v2/documenso/vdr-nda-unlock-gate',
    aliasPath: '/api/v2/documenso/r35-vdr-clickwrap-nda-unlock-gate',
    defaultCreatePayload: {
      gateName: 'r35-vdr-nda-gate-v1',
      dataRoomId: 'vdr-series-b-2026',
      requireClickwrapAcceptance: true,
      requireEmailVerification: true,
      applyDynamicWatermark: true,
      accessTtlHours: 72,
      allowedFolders: ['financials', 'legal', 'cap-table'],
    },
    defaultUpdatePatch: {
      status: 'GATE_ENFORCED',
      applyDynamicWatermark: true,
      vdrNote: 'Confirmed clickwrap NDA unlock gate enforcement and dynamic watermark rules',
    },
  },
  {
    id: 'R33-F53',
    name: '21 CFR Part 11 GxP Validation Pack',
    summary:
      'FDA 21 CFR Part 11 compliant electronic signatures with re-authentication prompts, meaning-of-signature records, and IQ/OQ/PQ evidence.',
    apiPath: '/api/v2/documenso/part11-gxp-validation',
    aliasPath: '/api/v2/documenso/21-cfr-part-11-gxp-validation-pack',
    defaultCreatePayload: {
      validationPackName: 'part11-gxp-pack-2026',
      regulationScope: '21-cfr-part-11',
      requireSigningReauth: true,
      captureSignatureMeaning: true,
      tamperEvidentAuditTrail: true,
      qualificationSuites: ['IQ', 'OQ', 'PQ'],
      retentionYears: 10,
    },
    defaultUpdatePatch: {
      status: 'VALIDATION_VERIFIED',
      requireSigningReauth: true,
      gxpNote: 'Validated 21 CFR Part 11 re-authentication, signature meaning, and IQ/OQ/PQ artifacts',
    },
  },
  {
    id: 'R33-F54',
    name: 'Payment-Gated Signing (Stripe / UPI)',
    summary:
      'Pre-signature payment settlement gates supporting Stripe and UPI rails with idempotent webhook confirmation and automatic release.',
    apiPath: '/api/v2/documenso/payment-gated-signing',
    aliasPath: '/api/v2/documenso/payment-gated-signing-stripe-upi',
    defaultCreatePayload: {
      gateProfileName: 'stripe-upi-payment-gate-v1',
      paymentProviders: ['stripe', 'upi'],
      currency: 'INR',
      amountMinorUnits: 500000,
      unlockSigningOnSettlement: true,
      requireWebhookSignatureCheck: true,
      paymentExpiryMinutes: 60,
    },
    defaultUpdatePatch: {
      status: 'PAYMENT_GATE_ACTIVE',
      requireWebhookSignatureCheck: true,
      paymentNote: 'Confirmed idempotent Stripe/UPI settlement verification before signing unlock',
    },
  },
  {
    id: 'R33-F55',
    name: 'Multi-Party Hybrid Parallel / Seq DAG',
    summary:
      'Acyclic multi-party routing graphs combining sequential approval stages, parallel signing branches, and quorum join conditions.',
    apiPath: '/api/v2/documenso/hybrid-routing-dag',
    aliasPath: '/api/v2/documenso/multi-party-hybrid-parallel-seq-dag',
    defaultCreatePayload: {
      graphName: 'hybrid-parallel-seq-dag-v1',
      enforceAcyclicGraph: true,
      maxParallelBranches: 16,
      defaultJoinPolicy: 'ALL_REQUIRED',
      stages: [
        { id: 'legal-review', mode: 'SEQUENTIAL', order: 1 },
        { id: 'exec-signoffs', mode: 'PARALLEL', order: 2 },
        { id: 'final-countersign', mode: 'SEQUENTIAL', order: 3 },
      ],
      failClosedOnCycle: true,
    },
    defaultUpdatePatch: {
      status: 'DAG_PUBLISHED',
      enforceAcyclicGraph: true,
      dagNote: 'Verified cycle-free DAG topology, parallel fan-out, and quorum join evaluation',
    },
  },
];

export type Batch11HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch11RequestOptions = {
  readonly method: Batch11HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch11Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch11UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch11Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch11Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch11Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch11Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch11Record[];
      readonly message: string;
    };

export type ParseBatch11ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch11Record | null {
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

export function generateIdempotencyKey(featureId: Batch11FeatureId): string {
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

export function buildBatch11RequestInit(options: Batch11RequestOptions): RequestInit {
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

export function parseBatch11UiState(input: ParseBatch11ResponseInput): Batch11UiState {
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

  const normalizedRecords: Batch11Record[] = [];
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
