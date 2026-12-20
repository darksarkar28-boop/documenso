export type Batch13FeatureId = 'R33-F61' | 'R33-F62' | 'R33-F63' | 'R33-F64' | 'R33-F65';

export type Batch13FeatureMetadata = {
  readonly id: Batch13FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_13_FEATURES: readonly Batch13FeatureMetadata[] = [
  {
    id: 'R33-F61',
    name: 'Approved Clause Library & Assembly',
    summary:
      'Versioned legal clause catalog with approval gates, conditional assembly rules, and locked fallback language enforcement.',
    apiPath: '/api/v2/documenso/clause-library-assembly',
    aliasPath: '/api/v2/documenso/approved-clause-library-assembly',
    defaultCreatePayload: {
      libraryName: 'approved-clause-library-v1',
      requireLegalApproval: true,
      enforceLockedFallbackClauses: true,
      allowDynamicAssemblyRules: true,
      jurisdictionTags: ['US', 'EU', 'UK'],
      maxClausesPerEnvelope: 40,
      trackClauseVersionDiff: true,
    },
    defaultUpdatePatch: {
      status: 'LIBRARY_APPROVED',
      requireLegalApproval: true,
      clauseNote: 'Verified clause approval workflow, fallback locking, and conditional assembly rules',
    },
  },
  {
    id: 'R33-F62',
    name: 'Mobile-First Reflow Signing UX',
    summary:
      'Responsive document reflow engine for small screens with touch-friendly signature capture, zoom-free navigation, and offline resilience.',
    apiPath: '/api/v2/documenso/mobile-reflow-signing',
    aliasPath: '/api/v2/documenso/mobile-first-reflow-signing-ux',
    defaultCreatePayload: {
      profileName: 'mobile-reflow-signing-v1',
      enableSemanticReflow: true,
      minTouchTargetPx: 44,
      supportOrientationLock: false,
      allowOfflineDraftResume: true,
      preserveOriginalPdfCoordinates: true,
      accessibilityHighContrast: true,
    },
    defaultUpdatePatch: {
      status: 'REFLOW_ACTIVE',
      enableSemanticReflow: true,
      reflowNote: 'Confirmed semantic reflow layout, touch target sizing, and PDF coordinate fidelity',
    },
  },
  {
    id: 'R33-F63',
    name: 'P7 HR Offer & Clinical Consent Packs',
    summary:
      'Pre-packaged multi-document HR offer letters and clinical consent bundles with sequential routing, retention policies, and HIPAA-aware logging.',
    apiPath: '/api/v2/documenso/hr-clinical-consent-packs',
    aliasPath: '/api/v2/documenso/p7-hr-offer-clinical-consent-packs',
    defaultCreatePayload: {
      packName: 'p7-hr-clinical-consent-pack-v1',
      packDomain: 'hr_and_clinical',
      bundleDocuments: ['offer_letter', 'nda_acknowledgement', 'clinical_consent_form'],
      enforceSequentialSigning: true,
      requireWitnessSignature: true,
      retentionYears: 7,
      redactPhiInAuditPreview: true,
    },
    defaultUpdatePatch: {
      status: 'PACK_PUBLISHED',
      enforceSequentialSigning: true,
      packNote: 'Validated bundle sequencing, witness signature gate, and retention policy controls',
    },
  },
  {
    id: 'R33-F64',
    name: 'Public PowerForms & Tablet Kiosk Mode',
    summary:
      'Self-service public signing links and shared tablet kiosk sessions with automatic reset, CAPTCHA abuse protection, and rate limits.',
    apiPath: '/api/v2/documenso/powerforms-kiosk-mode',
    aliasPath: '/api/v2/documenso/public-powerforms-tablet-kiosk-mode',
    defaultCreatePayload: {
      kioskName: 'public-powerform-kiosk-v1',
      allowPublicSelfService: true,
      kioskAutoResetSeconds: 30,
      clearSessionStorageOnComplete: true,
      enableAbuseRateLimit: true,
      maxSubmissionsPerHour: 60,
      requireEmailVerification: true,
    },
    defaultUpdatePatch: {
      status: 'KIOSK_LIVE',
      clearSessionStorageOnComplete: true,
      kioskNote: 'Confirmed kiosk session auto-reset, storage purge, and abuse throttling rules',
    },
  },
  {
    id: 'R33-F65',
    name: 'Signer Proof & Attachment Collector',
    summary:
      'Required supporting document collection during signing with MIME/size validation, malware scan gating, and tamper-evident attachment hashes.',
    apiPath: '/api/v2/documenso/signer-proof-attachments',
    aliasPath: '/api/v2/documenso/signer-proof-attachment-collector',
    defaultCreatePayload: {
      collectorName: 'signer-proof-collector-v1',
      allowedMimeTypes: ['application/pdf', 'image/png', 'image/jpeg'],
      maxFileSizeMb: 15,
      maxAttachmentsPerSigner: 5,
      requireMalwareScanPass: true,
      computeSha256EvidenceHash: true,
      mandatoryBeforeCompletion: true,
    },
    defaultUpdatePatch: {
      status: 'COLLECTOR_ENABLED',
      requireMalwareScanPass: true,
      collectorNote: 'Verified MIME allowlist, malware scan gating, and SHA-256 evidence hashing',
    },
  },
];

export type Batch13HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch13RequestOptions = {
  readonly method: Batch13HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch13Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch13UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch13Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch13Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch13Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch13Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch13Record[];
      readonly message: string;
    };

export type ParseBatch13ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch13Record | null {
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

export function generateIdempotencyKey(featureId: Batch13FeatureId): string {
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

export function buildBatch13RequestInit(options: Batch13RequestOptions): RequestInit {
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

export function parseBatch13UiState(input: ParseBatch13ResponseInput): Batch13UiState {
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

  const normalizedRecords: Batch13Record[] = [];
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
