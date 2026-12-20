export type Batch2FeatureId = 'R33-F06' | 'R33-F07' | 'R33-F08' | 'R33-F09' | 'R33-F10';

export type Batch2FeatureMetadata = {
  readonly id: Batch2FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_2_FEATURES: readonly Batch2FeatureMetadata[] = [
  {
    id: 'R33-F06',
    name: 'Dynamic Conditional & Calculated Fields',
    summary: 'Deterministic visibility rules and sandboxed formula evaluation across multi-signer envelope fields.',
    apiPath: '/api/v2/documenso/dynamic-fields',
    aliasPath: '/api/v2/documenso/dynamic-conditional-calculated-fields',
    defaultCreatePayload: {
      documentId: 'doc_dyn_001',
      fields: [
        {
          id: 'fld_qty',
          label: 'Seat Count',
          kind: 'NUMBER',
          value: 25,
          required: true,
        },
        {
          id: 'fld_unit_price',
          label: 'Unit Price',
          kind: 'NUMBER',
          value: 40,
          required: true,
        },
        {
          id: 'fld_total',
          label: 'Contract Total',
          kind: 'CALCULATED',
          formula: 'fld_qty * fld_unit_price',
          visibleWhen: {
            fieldId: 'fld_qty',
            operator: 'gt',
            value: 0,
          },
        },
      ],
    },
    defaultUpdatePatch: {
      status: 'EVALUATED',
      checkpointNote: 'Recalculated totals and verified conditional visibility graph',
    },
  },
  {
    id: 'R33-F07',
    name: '21 CFR Part 11 & PAdES-LTV Archival',
    summary: 'FDA 21 CFR Part 11 signing manifestation with PAdES-LTV DSS validation and immutable archival sealing.',
    apiPath: '/api/v2/documenso/cfr21-pades-ltv',
    aliasPath: '/api/v2/documenso/21-cfr-part-11-pades-ltv-archival',
    defaultCreatePayload: {
      documentId: 'doc_cfr21_001',
      signerEmail: 'qa-director@pharma.example',
      meaningOfSignature: 'QUALITY_APPROVAL',
      reauthMethod: 'WEBAUTHN_FIDO2',
      padesProfile: 'PAdES-LTV',
      retentionYears: 10,
      ocspStapled: true,
      crlEmbedded: true,
      documentSha256: 'b'.repeat(64),
    },
    defaultUpdatePatch: {
      status: 'ARCHIVED',
      archiveVerificationNote: 'PAdES-LTV DSS chain and RFC-3161 timestamp verified for long-term archival',
    },
  },
  {
    id: 'R33-F08',
    name: 'Payment-Gated Bulk Send Envelopes',
    summary: 'Batch envelope dispatch gated on verified payment intent capture with per-recipient settlement tracking.',
    apiPath: '/api/v2/documenso/payment-bulk-send',
    aliasPath: '/api/v2/documenso/payment-gated-bulk-send-envelopes',
    defaultCreatePayload: {
      templateId: 'tpl_order_form_v3',
      paymentProvider: 'stripe',
      currency: 'USD',
      amountCents: 25000,
      requirePaymentBeforeSigning: true,
      recipients: [
        {
          name: 'Alex Rivera',
          email: 'alex.rivera@acme.example',
          role: 'SIGNER',
        },
        {
          name: 'Priya Nair',
          email: 'priya.nair@acme.example',
          role: 'SIGNER',
        },
      ],
    },
    defaultUpdatePatch: {
      status: 'DISPATCHED',
      settlementNote: 'Payment intents confirmed and bulk send batch released',
    },
  },
  {
    id: 'R33-F09',
    name: 'AuthZed ReBAC Tenant Isolation',
    summary: 'Fine-grained relationship-based access control policies with SpiceDB/AuthZed tenant isolation checks.',
    apiPath: '/api/v2/documenso/rebac-isolation',
    aliasPath: '/api/v2/documenso/r22-authzed-rebac-tenant-isolation',
    defaultCreatePayload: {
      resourceType: 'envelope',
      resourceId: 'env_tenant_001',
      subjectType: 'user',
      subjectId: 'usr_reviewer_42',
      relation: 'viewer',
      enforceTenantBoundary: true,
      zedToken: 'zed_tok_2026_001',
    },
    defaultUpdatePatch: {
      status: 'ENFORCED',
      relation: 'signer',
      auditNote: 'Verified tenant isolation tuple and updated relation binding',
    },
  },
  {
    id: 'R33-F10',
    name: 'Unified AI Router & DLP Guardrails',
    summary: 'Policy-driven multi-model AI routing with pre-flight PII/PHI redaction and egress DLP enforcement.',
    apiPath: '/api/v2/documenso/ai-router-dlp',
    aliasPath: '/api/v2/documenso/r38-unified-ai-router-dlp-guardrails',
    defaultCreatePayload: {
      documentId: 'doc_dlp_001',
      taskType: 'CLAUSE_RISK_SUMMARY',
      routingPolicy: 'EU_SOVEREIGN_LOW_LATENCY',
      preferredModel: 'gemini-2.5-pro',
      dlpProfile: 'STRICT_PII_PHI_REDACTION',
      redactEntities: ['SSN', 'IBAN', 'CREDIT_CARD', 'EMAIL'],
      maxTokens: 2048,
    },
    defaultUpdatePatch: {
      status: 'GUARDRAIL_VERIFIED',
      dlpAction: 'REDACT_AND_ALLOW',
      reviewNote: 'DLP scan passed with zero unredacted sensitive tokens',
    },
  },
];

export type Batch2HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch2RequestOptions = {
  readonly method: Batch2HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch2Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch2UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch2Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch2Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch2Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch2Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch2Record[];
      readonly message: string;
    };

export type ParseBatch2ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch2Record | null {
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

export function generateIdempotencyKey(featureId: Batch2FeatureId): string {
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

export function buildBatch2RequestInit(options: Batch2RequestOptions): RequestInit {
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

export function parseBatch2UiState(input: ParseBatch2ResponseInput): Batch2UiState {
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

  const normalizedRecords: Batch2Record[] = [];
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
