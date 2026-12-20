export type Batch16FeatureId = 'R33-F76' | 'R33-F77' | 'R33-F78' | 'R33-F79' | 'R33-F80';

export type Batch16FeatureMetadata = {
  readonly id: Batch16FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_16_FEATURES: readonly Batch16FeatureMetadata[] = [
  {
    id: 'R33-F76',
    name: 'Tauri Desktop Signer Pro (PKCS#11 USB)',
    summary:
      'Native Tauri desktop signing client supporting PKCS#11 hardware USB tokens, smartcards, local digest verification, and offline signature export.',
    apiPath: '/api/v2/documenso/tauri-pkcs11-signer',
    aliasPath: '/api/v2/documenso/tauri-desktop-signer-pro-pkcs11-usb',
    defaultCreatePayload: {
      clientProfileName: 'tauri-pkcs11-signer-v1',
      enablePkcs11UsbTokens: true,
      supportedPlatforms: ['macos', 'windows', 'linux'],
      requireHardwarePinEntry: true,
      verifyLocalDocumentDigest: true,
      allowOfflineSignatureExport: true,
      autoLockIdleSeconds: 300,
    },
    defaultUpdatePatch: {
      status: 'SIGNER_READY',
      enablePkcs11UsbTokens: true,
      signerNote: 'Verified PKCS#11 USB token detection, PIN enforcement, and local digest signing flow',
    },
  },
  {
    id: 'R33-F77',
    name: 'Sovereign Air-Gapped Enterprise Helm',
    summary:
      'Self-contained Helm chart distribution for air-gapped enterprise Kubernetes clusters with offline image bundles, strict egress blocks, and local PKI.',
    apiPath: '/api/v2/documenso/sovereign-airgap-helm',
    aliasPath: '/api/v2/documenso/sovereign-air-gapped-enterprise-helm',
    defaultCreatePayload: {
      releaseName: 'sovereign-airgap-helm-v1',
      airGappedMode: true,
      bundleContainerImages: true,
      enforceZeroEgressNetworkPolicy: true,
      useLocalPkiTrustStore: true,
      replicaCount: 3,
      enableSignedChartVerification: true,
    },
    defaultUpdatePatch: {
      status: 'HELM_DEPLOYED',
      enforceZeroEgressNetworkPolicy: true,
      helmNote: 'Confirmed air-gapped image mirror integrity, signed Helm chart checks, and zero-egress policy',
    },
  },
  {
    id: 'R33-F78',
    name: 'One-Click DocuSign / PandaDoc Migrator',
    summary:
      'Automated migration pipeline importing templates, envelopes, signer roles, and audit trails from DocuSign and PandaDoc with dry-run validation.',
    apiPath: '/api/v2/documenso/docusign-pandadoc-migrator',
    aliasPath: '/api/v2/documenso/one-click-docusign-pandadoc-migrator',
    defaultCreatePayload: {
      migrationJobName: 'docusign-pandadoc-migrator-v1',
      sourceProviders: ['docusign', 'pandadoc'],
      importTemplates: true,
      importCompletedEnvelopes: true,
      preserveAuditCertificates: true,
      runDryRunValidationFirst: true,
      batchSize: 50,
    },
    defaultUpdatePatch: {
      status: 'MIGRATION_VALIDATED',
      preserveAuditCertificates: true,
      migrationNote: 'Validated template mapping, signer role parity, and audit certificate preservation',
    },
  },
  {
    id: 'R33-F79',
    name: 'Open-Weight AI Model Research',
    summary:
      'Evaluation registry for self-hosted open-weight AI models covering clause extraction accuracy, latency benchmarks, privacy isolation, and quantization.',
    apiPath: '/api/v2/documenso/open-weight-ai-research',
    aliasPath: '/api/v2/documenso/open-weight-ai-model-research',
    defaultCreatePayload: {
      experimentName: 'open-weight-ai-research-v1',
      modelFamily: 'llama-3-instruct',
      quantization: 'q8_0',
      enforceSelfHostedInference: true,
      benchmarkTasks: ['clause_extraction', 'obligation_summary', 'redline_diff'],
      maxLatencyMs: 2500,
      disableExternalTelemetry: true,
    },
    defaultUpdatePatch: {
      status: 'BENCHMARK_VERIFIED',
      enforceSelfHostedInference: true,
      researchNote: 'Completed accuracy benchmark, latency profiling, and zero-telemetry verification',
    },
  },
  {
    id: 'R33-F80',
    name: 'Autonomous Natural-Language AI Execution',
    summary:
      'Policy-gated natural-language workflow engine translating user intents into audited Documenso API plans with human-in-the-loop approval checkpoints.',
    apiPath: '/api/v2/documenso/autonomous-nl-ai-execution',
    aliasPath: '/api/v2/documenso/autonomous-natural-language-ai-execution',
    defaultCreatePayload: {
      policyName: 'autonomous-nl-ai-execution-v1',
      requireHumanApprovalForSend: true,
      enablePlanDryRunPreview: true,
      maxActionsPerRun: 10,
      allowedToolScopes: ['envelope.draft', 'recipient.add', 'field.place'],
      logFullExecutionTrace: true,
      failClosedOnPolicyViolation: true,
    },
    defaultUpdatePatch: {
      status: 'EXECUTION_GUARDED',
      requireHumanApprovalForSend: true,
      executionNote: 'Confirmed dry-run plan preview, tool-scope allowlist, and human approval gate enforcement',
    },
  },
];

export type Batch16HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch16RequestOptions = {
  readonly method: Batch16HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch16Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch16UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch16Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch16Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch16Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch16Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch16Record[];
      readonly message: string;
    };

export type ParseBatch16ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch16Record | null {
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

export function generateIdempotencyKey(featureId: Batch16FeatureId): string {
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

export function buildBatch16RequestInit(options: Batch16RequestOptions): RequestInit {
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

export function parseBatch16UiState(input: ParseBatch16ResponseInput): Batch16UiState {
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

  const normalizedRecords: Batch16Record[] = [];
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
