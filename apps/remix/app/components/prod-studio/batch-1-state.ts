export type Batch1FeatureId = 'R33-F01' | 'R33-F02' | 'R33-F03' | 'R33-F04' | 'R33-F05';

export type Batch1FeatureMetadata = {
  readonly id: Batch1FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_1_FEATURES: readonly Batch1FeatureMetadata[] = [
  {
    id: 'R33-F01',
    name: 'Multi-Provider eIDAS QES & Aadhaar eSign',
    summary: 'Qualified electronic signature orchestration across EU eIDAS QTSP and India Aadhaar eSign gateways.',
    apiPath: '/api/v2/documenso/qes-aadhaar',
    aliasPath: '/api/v2/documenso/multi-provider-eidas-qes-aadhaar-esign',
    defaultCreatePayload: {
      documentId: 'doc_qes_001',
      signerEmail: 'signer@example.com',
      assuranceLevel: 'QES',
      providerProfile: 'hybrid_eu_in',
      documentSha256: 'a'.repeat(64),
      workflowSteps: [
        {
          id: 'step_eu_qes',
          provider: 'eidas_qes_csc',
          jurisdiction: 'EU',
          dependsOn: [],
        },
        {
          id: 'step_in_aadhaar',
          provider: 'aadhaar_esign_esp',
          jurisdiction: 'IN',
          dependsOn: ['step_eu_qes'],
        },
      ],
    },
    defaultUpdatePatch: {
      status: 'SIGNED',
      checkpointNote: 'Verified QES + Aadhaar eSign completion',
    },
  },
  {
    id: 'R33-F02',
    name: 'BYO-HSM & RFC 3161 Cryptographic Sealing',
    summary: 'Customer-managed HSM key binding and RFC 3161 trusted timestamp authority sealing.',
    apiPath: '/api/v2/documenso/byo-hsm',
    aliasPath: '/api/v2/documenso/byo-hsm-rfc-3161-cryptographic-sealing',
    defaultCreatePayload: {
      documentId: 'doc_hsm_001',
      hsmProvider: 'aws_cloudhsm',
      keyReference: 'arn:aws:cloudhsm:eu-central-1:123456789012:key/prod-seal-01',
      keyWrapAlgorithm: 'AES-256-GCM',
      digestAlgorithm: 'sha256',
      documentChunks: ['chunk-header-01', 'chunk-body-02'],
      tsaEndpoint: 'https://tsa.signet.internal/rfc3161',
    },
    defaultUpdatePatch: {
      status: 'VERIFIED',
      reason: 'RFC-3161 timestamp verified against customer HSM key',
    },
  },
  {
    id: 'R33-F03',
    name: 'OCR & AI Auto-Field Placement',
    summary: 'Automated signature, date, and form field detection powered by OCR and layout inference.',
    apiPath: '/api/v2/documenso/auto-fields',
    aliasPath: '/api/v2/documenso/r34-ocr-r38-ai-auto-field-placement',
    defaultCreatePayload: {
      documentId: 'doc_ocr_001',
      mode: 'HEURISTIC_OCR',
      minConfidence: 0.6,
      ocrTokens: [
        {
          text: 'Authorized Signature',
          page: 1,
          x: 0.12,
          y: 0.72,
          width: 0.28,
          height: 0.05,
          confidence: 0.96,
        },
        {
          text: 'Date Signed',
          page: 1,
          x: 0.55,
          y: 0.72,
          width: 0.18,
          height: 0.04,
          confidence: 0.94,
        },
      ],
    },
    defaultUpdatePatch: {
      status: 'REVIEWED',
      deltas: [
        {
          fieldId: 'fld_sig_manual_1',
          fieldType: 'SIGNATURE',
          recipientRole: 'SIGNER_1',
          page: 1,
          x: 0.14,
          y: 0.78,
          width: 0.25,
          height: 0.06,
          confidence: 1,
          lamportClock: 2,
          operation: 'UPSERT',
        },
      ],
    },
  },
  {
    id: 'R33-F04',
    name: 'Embedded White-Label Signing SDK',
    summary: 'Tenant-branded embedded signing session configurations with origin allowlists and theme tokens.',
    apiPath: '/api/v2/documenso/embedded-sdk',
    aliasPath: '/api/v2/documenso/embedded-white-label-signing-sdk',
    defaultCreatePayload: {
      documentId: 'doc_sdk_001',
      signerEmail: 'embedded-signer@acme.example',
      allowedOrigins: ['https://app.acme.example'],
      productionMode: true,
      scope: 'VIEW_AND_SIGN',
      expiresInSeconds: 3600,
      theme: {
        primaryColor: '#0F766E',
        accentColor: '#2563EB',
        backgroundColor: '#FFFFFF',
        textColor: '#0F172A',
        hidePoweredBy: true,
      },
    },
    defaultUpdatePatch: {
      status: 'COMPLETED',
      scope: 'COMPLETED_ONLY',
    },
  },
  {
    id: 'R33-F05',
    name: 'CRM Deal-to-Signature Auto-Sync',
    summary: 'Bi-directional CRM opportunity stage synchronization with signature envelopes and webhooks.',
    apiPath: '/api/v2/documenso/crm-sync',
    aliasPath: '/api/v2/documenso/r26-crm-deal-to-signature-auto-sync',
    defaultCreatePayload: {
      crmProvider: 'hubspot',
      dealId: 'deal_98765',
      dealStage: 'contract_sent',
      dealAmount: 48000,
      currency: 'USD',
      region: 'EU',
      accountTier: 'enterprise',
      templateId: 'tpl_msa_v2',
      rules: [
        {
          id: 'rule_stage',
          conditionField: 'dealStage',
          operator: 'eq',
          expectedValue: 'contract_sent',
          action: 'CREATE_ENVELOPE',
          dependsOn: [],
        },
        {
          id: 'rule_amount',
          conditionField: 'dealAmount',
          operator: 'gte',
          expectedValue: 25000,
          action: 'LOCK_DEAL_STAGE',
          dependsOn: ['rule_stage'],
        },
      ],
    },
    defaultUpdatePatch: {
      status: 'SYNCED',
      envelopeId: 'env_12345',
    },
  },
];

export type Batch1HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch1RequestOptions = {
  readonly method: Batch1HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch1Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch1UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch1Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch1Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch1Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch1Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch1Record[];
      readonly message: string;
    };

export type ParseBatch1ResponseInput = {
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

function isRecordObject(value: unknown): value is Record<string, unknown> {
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

function extractMessageFromBody(body: unknown): string | undefined {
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

function normalizeRecord(raw: unknown, index: number): Batch1Record | null {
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

export function generateIdempotencyKey(featureId: Batch1FeatureId): string {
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

export function buildBatch1RequestInit(options: Batch1RequestOptions): RequestInit {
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

export function parseBatch1UiState(input: ParseBatch1ResponseInput): Batch1UiState {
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

  const normalizedRecords: Batch1Record[] = [];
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
