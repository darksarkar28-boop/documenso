export type Batch7FeatureId = 'R33-F31' | 'R33-F32' | 'R33-F33' | 'R33-F34' | 'R33-F35';

export type Batch7FeatureMetadata = {
  readonly id: Batch7FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_7_FEATURES: readonly Batch7FeatureMetadata[] = [
  {
    id: 'R33-F31',
    name: 'Air-Gapped Sovereign Docker & Helm Bundle',
    summary:
      'Signed offline container bundles, Helm chart provenance manifests, and zero-egress air-gap verification policies.',
    apiPath: '/api/v2/documenso/sovereign-bundle',
    aliasPath: '/api/v2/documenso/air-gapped-sovereign-docker-helm-bundle',
    defaultCreatePayload: {
      bundleName: 'sovereign-helm-airgap-2026-q4',
      distributionFormat: 'helm-oci-tar',
      helmChartVersion: '3.7.0',
      verifyImageSignatures: true,
      enforceZeroEgress: true,
      sbomIncluded: true,
      targetArchitecture: 'linux/amd64',
    },
    defaultUpdatePatch: {
      status: 'BUNDLE_VERIFIED',
      verifyImageSignatures: true,
      bundleNote: 'Verified Cosign digest chain and zero-egress Helm values manifest for air-gapped rollout',
    },
  },
  {
    id: 'R33-F32',
    name: 'Sandboxed Plugin Marketplace & Hook Runtime',
    summary:
      'Isolated WebAssembly/worker plugin sandboxes, signed lifecycle hook manifests, and scoped capability permissions.',
    apiPath: '/api/v2/documenso/plugin-runtime',
    aliasPath: '/api/v2/documenso/sandboxed-plugin-marketplace-hook-runtime',
    defaultCreatePayload: {
      pluginSlug: 'crm-deal-sync-hook',
      runtimeEngine: 'wasm-isolate-v2',
      hookEvents: ['document.created', 'document.completed'],
      maxMemoryMb: 64,
      maxExecutionMs: 2500,
      networkEgressAllowed: false,
      signedManifestRequired: true,
    },
    defaultUpdatePatch: {
      status: 'PLUGIN_APPROVED',
      maxExecutionMs: 3000,
      runtimeNote: 'Confirmed sandbox capability boundaries and signed lifecycle hook signature check',
    },
  },
  {
    id: 'R33-F33',
    name: 'Full i18n, RTL & Regional Compliance Pack',
    summary:
      'Locale message catalogs, bidirectional RTL layout profiles, and jurisdiction-specific e-signature compliance packs.',
    apiPath: '/api/v2/documenso/i18n-compliance',
    aliasPath: '/api/v2/documenso/full-i18n-rtl-regional-compliance-pack',
    defaultCreatePayload: {
      packName: 'emea-apac-rtl-compliance-v1',
      defaultLocale: 'en-US',
      supportedLocales: ['en-US', 'ar-SA', 'he-IL', 'de-DE', 'fr-FR', 'ja-JP'],
      rtlEnabled: true,
      complianceRegimes: ['eIDAS', 'GDPR', 'ESIGN', 'UETA'],
      dataResidencyRegion: 'eu-central-1',
      localizedAuditCertificates: true,
    },
    defaultUpdatePatch: {
      status: 'PACK_ACTIVE',
      rtlEnabled: true,
      complianceNote: 'Validated RTL PDF certificate rendering and regional eIDAS disclosure strings',
    },
  },
  {
    id: 'R33-F34',
    name: 'Offline-First Responsive PWA & Push Alerts',
    summary:
      'Service-worker cache manifests, conflict-safe offline signing queues, and VAPID-signed web push alert policies.',
    apiPath: '/api/v2/documenso/offline-pwa',
    aliasPath: '/api/v2/documenso/offline-first-responsive-pwa-push-alerts',
    defaultCreatePayload: {
      profileName: 'mobile-field-signing-pwa',
      offlineQueueEnabled: true,
      maxCachedDocuments: 50,
      syncStrategy: 'optimistic-version-check',
      webPushEnabled: true,
      pushTopics: ['signing.requested', 'signing.completed', 'reminder.due'],
      installPromptEnabled: true,
    },
    defaultUpdatePatch: {
      status: 'PWA_SYNCED',
      maxCachedDocuments: 75,
      pwaNote: 'Verified service-worker precache integrity and encrypted web push notification delivery',
    },
  },
  {
    id: 'R33-F35',
    name: 'Self-Optimizing Autonomous Domain Agent v2',
    summary:
      'Goal-bounded autonomous workflow policies, confidence-gated human approvals, and continuous evaluation telemetry.',
    apiPath: '/api/v2/documenso/autonomous-agent-v2',
    aliasPath: '/api/v2/documenso/self-optimizing-autonomous-domain-agent-v2',
    defaultCreatePayload: {
      agentName: 'contract-ops-optimizer-v2',
      autonomyTier: 'supervised-approve',
      minAutoExecuteConfidence: 0.92,
      maxActionsPerHour: 20,
      requireHumanApprovalForSend: true,
      evaluationMetric: 'completion_sla_hours',
      rollbackOnDrift: true,
    },
    defaultUpdatePatch: {
      status: 'AGENT_CALIBRATED',
      minAutoExecuteConfidence: 0.95,
      agentNote: 'Raised confidence threshold and confirmed automatic drift-rollback guardrail',
    },
  },
];

export type Batch7HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch7RequestOptions = {
  readonly method: Batch7HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch7Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch7UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch7Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch7Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch7Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch7Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch7Record[];
      readonly message: string;
    };

export type ParseBatch7ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch7Record | null {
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

export function generateIdempotencyKey(featureId: Batch7FeatureId): string {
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

export function buildBatch7RequestInit(options: Batch7RequestOptions): RequestInit {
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

export function parseBatch7UiState(input: ParseBatch7ResponseInput): Batch7UiState {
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

  const normalizedRecords: Batch7Record[] = [];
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
