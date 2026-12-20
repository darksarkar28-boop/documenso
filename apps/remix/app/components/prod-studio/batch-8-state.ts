export type Batch8FeatureId = 'R33-F36' | 'R33-F37' | 'R33-F38' | 'R33-F39' | 'R33-F40';

export type Batch8FeatureMetadata = {
  readonly id: Batch8FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_8_FEATURES: readonly Batch8FeatureMetadata[] = [
  {
    id: 'R33-F36',
    name: 'Active-Active Multi-Region Geo-Replication',
    summary:
      'Multi-region active-active replication topologies, conflict-resolution quorums, and automated regional failover policies.',
    apiPath: '/api/v2/documenso/multi-region',
    aliasPath: '/api/v2/documenso/active-active-multi-region-geo-replication',
    defaultCreatePayload: {
      topologyName: 'global-active-active-tri-region',
      primaryRegion: 'us-east-1',
      replicaRegions: ['eu-central-1', 'ap-south-1'],
      replicationMode: 'active-active-crdt',
      maxReplicationLagMs: 250,
      quorumWriteFactor: 2,
      autoFailoverEnabled: true,
    },
    defaultUpdatePatch: {
      status: 'REPLICATION_HEALTHY',
      maxReplicationLagMs: 180,
      regionNote: 'Verified cross-region quorum convergence and automated failover drill telemetry',
    },
  },
  {
    id: 'R33-F37',
    name: 'Cross-Org Federated Sharing & Data Marketplace',
    summary:
      'Scoped cross-organization federation agreements, signed data-sharing contracts, and marketplace catalog governance.',
    apiPath: '/api/v2/documenso/federated-sharing',
    aliasPath: '/api/v2/documenso/cross-org-federated-sharing-data-marketplace',
    defaultCreatePayload: {
      agreementName: 'partner-template-federation-v1',
      sharingScope: 'verified-templates-and-schemas',
      federatedOrgAllowlist: ['org-acme-legal', 'org-globex-ops'],
      requireMutualTls: true,
      redactionPolicy: 'pii-tokenized',
      marketplaceVisibility: 'partner-directory',
      attributionRequired: true,
    },
    defaultUpdatePatch: {
      status: 'FEDERATION_ACTIVE',
      requireMutualTls: true,
      federationNote: 'Confirmed mTLS trust anchors and tokenized PII redaction policy for partner exchange',
    },
  },
  {
    id: 'R33-F38',
    name: 'Web App Session Bootstrap',
    summary:
      'Signed session bootstrap manifests, tenant context hydration settings, and feature-flag initialization envelopes.',
    apiPath: '/api/v2/documenso/web-app',
    aliasPath: '/api/v2/documenso/session-bootstrap',
    defaultCreatePayload: {
      profileName: 'prod-web-session-bootstrap-v2',
      hydrationMode: 'edge-streaming',
      sessionTtlMinutes: 480,
      includeOrgCapabilities: true,
      includeFeatureFlags: true,
      csrfDoubleSubmitRequired: true,
      cookieSameSite: 'Lax',
    },
    defaultUpdatePatch: {
      status: 'BOOTSTRAP_VERIFIED',
      sessionTtlMinutes: 360,
      bootstrapNote: 'Validated HttpOnly session cookie hydration and strict CSRF double-submit verification',
    },
  },
  {
    id: 'R33-F39',
    name: 'Standalone Desktop App & Smartcard Signer',
    summary:
      'Cross-platform desktop signing clients, PKCS#11 hardware smartcard bridge configs, and code-signed auto-update channels.',
    apiPath: '/api/v2/documenso/desktop-app',
    aliasPath: '/api/v2/documenso/standalone-desktop-app-documenso-smartcard-signe',
    defaultCreatePayload: {
      channelName: 'desktop-smartcard-lts-2026',
      targetPlatforms: ['macos-arm64', 'windows-x64', 'linux-appimage'],
      smartcardProtocols: ['PKCS11', 'CCID', 'PIV'],
      requireHardwarePinPrompt: true,
      offlineSigningEnabled: true,
      autoUpdateSignedManifest: true,
      minClientVersion: '2.8.0',
    },
    defaultUpdatePatch: {
      status: 'CLIENT_CERTIFIED',
      minClientVersion: '2.8.1',
      desktopNote: 'Verified PKCS#11 smartcard bridge attestation and notarized auto-update signature chain',
    },
  },
  {
    id: 'R33-F40',
    name: 'Final Platform Integration & Signet Document Cloud',
    summary:
      'Unified end-to-end platform integration manifests binding Documenso workflows to the P2 Signet Document Cloud plane.',
    apiPath: '/api/v2/documenso/platform-integration',
    aliasPath: '/api/v2/documenso/final-platform-integration-p2-signet-document-cloud',
    defaultCreatePayload: {
      integrationName: 'p2-signet-document-cloud-ga',
      controlPlaneRegion: 'global-federated',
      linkedSubsystems: ['audit-ledger', 'kms-vault', 'multi-region', 'desktop-signer'],
      webhookSigningAlgorithm: 'HMAC-SHA256',
      endToEndSloPercent: 99.95,
      strictSchemaValidation: true,
      cutoverPhase: 'ga-ready',
    },
    defaultUpdatePatch: {
      status: 'INTEGRATION_CERTIFIED',
      cutoverPhase: 'ga-live',
      integrationNote: 'Completed Signet Document Cloud smoke verification and end-to-end SLO baseline check',
    },
  },
];

export type Batch8HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch8RequestOptions = {
  readonly method: Batch8HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch8Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch8UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch8Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch8Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch8Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch8Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch8Record[];
      readonly message: string;
    };

export type ParseBatch8ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch8Record | null {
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

export function generateIdempotencyKey(featureId: Batch8FeatureId): string {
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

export function buildBatch8RequestInit(options: Batch8RequestOptions): RequestInit {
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

export function parseBatch8UiState(input: ParseBatch8ResponseInput): Batch8UiState {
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

  const normalizedRecords: Batch8Record[] = [];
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
