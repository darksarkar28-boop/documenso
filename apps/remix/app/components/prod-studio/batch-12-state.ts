export type Batch12FeatureId = 'R33-F56' | 'R33-F57' | 'R33-F58' | 'R33-F59' | 'R33-F60';

export type Batch12FeatureMetadata = {
  readonly id: Batch12FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_12_FEATURES: readonly Batch12FeatureMetadata[] = [
  {
    id: 'R33-F56',
    name: 'Bulk CSV / API Mass Envelope Engine',
    summary:
      'High-throughput CSV and API batch envelope dispatch with row-level schema validation, throttling controls, and partial-failure retry queues.',
    apiPath: '/api/v2/documenso/bulk-csv-envelope-engine',
    aliasPath: '/api/v2/documenso/bulk-csv-api-mass-envelope-engine',
    defaultCreatePayload: {
      batchName: 'bulk-csv-dispatch-v1',
      sourceFormat: 'csv',
      maxRowsPerBatch: 5000,
      validateRecipientSchema: true,
      dryRunBeforeDispatch: true,
      throttlePerMinute: 120,
      retryFailedRows: true,
    },
    defaultUpdatePatch: {
      status: 'BATCH_ACTIVE',
      retryFailedRows: true,
      bulkNote: 'Verified CSV schema validation, rate throttling, and dead-letter row retry policy',
    },
  },
  {
    id: 'R33-F57',
    name: 'Biometric Passkey & Gov-ID Signer MFA',
    summary:
      'Step-up signer authentication combining WebAuthn biometric passkeys, government ID verification checks, and risk-tiered MFA policies.',
    apiPath: '/api/v2/documenso/signer-mfa-gov-id',
    aliasPath: '/api/v2/documenso/biometric-passkey-gov-id-signer-mfa',
    defaultCreatePayload: {
      policyName: 'signer-mfa-gov-id-v1',
      requireWebAuthnPasskey: true,
      requireGovIdVerification: true,
      livenessCheckRequired: true,
      allowedIdTypes: ['passport', 'drivers_license', 'national_id'],
      assuranceLevel: 'IAL2_AAL2',
      stepUpTtlMinutes: 15,
    },
    defaultUpdatePatch: {
      status: 'MFA_POLICY_ENFORCED',
      requireWebAuthnPasskey: true,
      mfaNote: 'Confirmed WebAuthn passkey enrollment and government ID liveness verification gates',
    },
  },
  {
    id: 'R33-F58',
    name: 'Remote Online Notarization (RON)',
    summary:
      'Commissioned notary session orchestration with KBA identity proofing, tamper-evident digital notary seals, and A/V journal archival.',
    apiPath: '/api/v2/documenso/remote-online-notarization',
    aliasPath: '/api/v2/documenso/remote-online-notarization-ron',
    defaultCreatePayload: {
      sessionProfileName: 'ron-notary-session-v1',
      jurisdiction: 'US-FL',
      requireKbaProofing: true,
      requireAudioVideoRecording: true,
      applyDigitalNotarySeal: true,
      journalRetentionYears: 10,
      notaryCredentialVerified: true,
    },
    defaultUpdatePatch: {
      status: 'RON_SESSION_READY',
      applyDigitalNotarySeal: true,
      ronNote: 'Validated KBA proofing, A/V recording retention, and tamper-evident notary seal binding',
    },
  },
  {
    id: 'R33-F59',
    name: 'Zero-Knowledge R08 E2EE Envelope Vault',
    summary:
      'Client-side end-to-end encrypted envelope storage with zero-knowledge key wrapping, envelope rotation schedules, and verifiable integrity proofs.',
    apiPath: '/api/v2/documenso/e2ee-envelope-vault',
    aliasPath: '/api/v2/documenso/zero-knowledge-r08-e2ee-envelope-vault',
    defaultCreatePayload: {
      vaultName: 'r08-zk-e2ee-vault-v1',
      encryptionScheme: 'AES-256-GCM',
      keyWrappingMode: 'client-side-zk',
      zeroKnowledgeProofEnabled: true,
      keyRotationDays: 90,
      allowServerPlaintextAccess: false,
      integrityHashAlgorithm: 'SHA-384',
    },
    defaultUpdatePatch: {
      status: 'VAULT_SEALED',
      allowServerPlaintextAccess: false,
      vaultNote: 'Confirmed zero-knowledge key wrapping, rotation schedule, and zero plaintext exposure',
    },
  },
  {
    id: 'R33-F60',
    name: 'Post-Sign Obligation & Renewal Radar',
    summary:
      'Automated post-signature extraction and tracking of renewal windows, notice deadlines, SLAs, and multi-channel escalation alerts.',
    apiPath: '/api/v2/documenso/obligation-renewal-radar',
    aliasPath: '/api/v2/documenso/post-sign-obligation-renewal-radar',
    defaultCreatePayload: {
      radarName: 'post-sign-renewal-radar-v1',
      trackAutoRenewals: true,
      noticeWindowDays: [90, 60, 30, 7],
      extractObligationClauses: true,
      escalationChannels: ['email', 'webhook', 'in_app'],
      slaBreachAlertEnabled: true,
      archiveExpiredContracts: true,
    },
    defaultUpdatePatch: {
      status: 'RADAR_MONITORING',
      trackAutoRenewals: true,
      radarNote: 'Verified renewal notice intervals, SLA breach alerts, and obligation escalation routing',
    },
  },
];

export type Batch12HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch12RequestOptions = {
  readonly method: Batch12HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch12Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch12UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch12Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch12Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch12Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch12Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch12Record[];
      readonly message: string;
    };

export type ParseBatch12ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch12Record | null {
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

export function generateIdempotencyKey(featureId: Batch12FeatureId): string {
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

export function buildBatch12RequestInit(options: Batch12RequestOptions): RequestInit {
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

export function parseBatch12UiState(input: ParseBatch12ResponseInput): Batch12UiState {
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

  const normalizedRecords: Batch12Record[] = [];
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
