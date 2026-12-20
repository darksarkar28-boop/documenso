export type Batch4FeatureId = 'R33-F16' | 'R33-F17' | 'R33-F18' | 'R33-F19' | 'R33-F20';

export type Batch4FeatureMetadata = {
  readonly id: Batch4FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_4_FEATURES: readonly Batch4FeatureMetadata[] = [
  {
    id: 'R33-F16',
    name: 'Frozen v1.0 OpenAPI, gRPC & Typed Client SDKs',
    summary: 'Version-frozen OpenAPI 3.1/gRPC API grants, scoped SDK tokens, and typed client compatibility checks.',
    apiPath: '/api/v2/documenso/sdk-api-grants',
    aliasPath: '/api/v2/documenso/frozen-v1-0-openapi-grpc-typed-client-sdks',
    defaultCreatePayload: {
      grantName: 'partner-sdk-grant-v1',
      apiContractVersion: '1.0.0',
      transportProtocols: ['openapi-3.1', 'grpc'],
      sdkLanguages: ['typescript', 'python', 'go'],
      allowedScopes: ['documents:read', 'envelopes:write'],
      rateLimitRpm: 600,
      contractFrozen: true,
    },
    defaultUpdatePatch: {
      status: 'GRANT_ACTIVE',
      rateLimitRpm: 1200,
      verificationNote: 'Verified frozen v1.0 OpenAPI and gRPC typed client SDK compatibility',
    },
  },
  {
    id: 'R33-F17',
    name: 'Postgres & Object Store Partitioning & Backup',
    summary: 'Tenant-aware Postgres partitioning, object-store lifecycle tiers, and PITR backup verification.',
    apiPath: '/api/v2/documenso/storage-partitions',
    aliasPath: '/api/v2/documenso/postgres-object-store-partitioning-backup',
    defaultCreatePayload: {
      partitionName: 'envelopes_2026_q4',
      engine: 'postgres-16',
      partitionStrategy: 'RANGE_CREATED_AT',
      objectStoreBucket: 'documenso-prod-artifacts-encrypted',
      retentionDays: 2555,
      pitrEnabled: true,
      backupScheduleCron: '0 2 * * *',
    },
    defaultUpdatePatch: {
      status: 'BACKUP_VERIFIED',
      lastRestoreDrillPassed: true,
      verificationNote: 'Confirmed partition pruning and encrypted object-store snapshot integrity',
    },
  },
  {
    id: 'R33-F18',
    name: 'Zero-Knowledge E2EE Sensitive Vault Mode',
    summary: 'Client-held key envelope encryption, zero-knowledge vault policies, and attested key rotation.',
    apiPath: '/api/v2/documenso/e2ee-vault',
    aliasPath: '/api/v2/documenso/r08-zero-knowledge-e2ee-sensitive-vault-mode',
    defaultCreatePayload: {
      vaultName: 'executive-legal-vault',
      cipherSuite: 'AES-256-GCM',
      keyWrapAlgorithm: 'RSA-OAEP-4096',
      zeroKnowledgeEnforced: true,
      keyCustodyMode: 'CUSTOMER_MANAGED_KMS',
      rotationIntervalDays: 90,
      requireHardwareAttestation: true,
    },
    defaultUpdatePatch: {
      status: 'VAULT_SEALED',
      rotationIntervalDays: 60,
      securityNote: 'Verified zero-knowledge client envelope wrapping and key rotation policy',
    },
  },
  {
    id: 'R33-F19',
    name: 'Zero-Friction Importer & Interactive Templates',
    summary: 'Automated legacy envelope migration, PDF field auto-mapping, and interactive reusable templates.',
    apiPath: '/api/v2/documenso/onboarding-importer',
    aliasPath: '/api/v2/documenso/zero-friction-importer-interactive-templates',
    defaultCreatePayload: {
      jobName: 'legacy-nda-template-import',
      sourceProvider: 'docusign-archive',
      templateCount: 12,
      autoMapRecipientRoles: true,
      interactivePreviewEnabled: true,
      preserveAuditMetadata: true,
      dryRun: false,
    },
    defaultUpdatePatch: {
      status: 'IMPORT_COMPLETED',
      validatedTemplateCount: 12,
      migrationNote: 'Interactive template bindings and field mappings verified post-import',
    },
  },
  {
    id: 'R33-F20',
    name: 'Stripe Usage Metering & Self-Serve Billing',
    summary: 'Stripe metered subscription entitlements, overage guardrails, and self-serve plan management.',
    apiPath: '/api/v2/documenso/billing-entitlements',
    aliasPath: '/api/v2/documenso/stripe-usage-metering-self-serve-billing',
    defaultCreatePayload: {
      planCode: 'enterprise_metered_v2',
      stripePriceId: 'price_prod_envelopes_metered',
      billingCycle: 'MONTHLY',
      includedEnvelopes: 5000,
      overageUnitCents: 18,
      selfServeUpgradeEnabled: true,
      meterEventName: 'documenso.envelope.sent',
    },
    defaultUpdatePatch: {
      status: 'ENTITLEMENT_ACTIVE',
      includedEnvelopes: 10000,
      billingNote: 'Synced Stripe metered usage entitlement and self-serve tier quota',
    },
  },
];

export type Batch4HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch4RequestOptions = {
  readonly method: Batch4HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch4Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch4UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch4Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch4Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch4Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch4Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch4Record[];
      readonly message: string;
    };

export type ParseBatch4ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch4Record | null {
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

export function generateIdempotencyKey(featureId: Batch4FeatureId): string {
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

export function buildBatch4RequestInit(options: Batch4RequestOptions): RequestInit {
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

export function parseBatch4UiState(input: ParseBatch4ResponseInput): Batch4UiState {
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

  const normalizedRecords: Batch4Record[] = [];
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
