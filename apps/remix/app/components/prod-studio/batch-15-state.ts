export type Batch15FeatureId = 'R33-F71' | 'R33-F72' | 'R33-F73' | 'R33-F74' | 'R33-F75';

export type Batch15FeatureMetadata = {
  readonly id: Batch15FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_15_FEATURES: readonly Batch15FeatureMetadata[] = [
  {
    id: 'R33-F71',
    name: 'Sovereign Regional Data Sharding',
    summary:
      'Geo-pinned regional data sharding enforcing strict residency boundaries, tenant-to-region routing, and cross-border replication blocks.',
    apiPath: '/api/v2/documenso/sovereign-data-sharding',
    aliasPath: '/api/v2/documenso/sovereign-regional-data-sharding',
    defaultCreatePayload: {
      shardPolicyName: 'sovereign-data-sharding-v1',
      primaryRegion: 'eu-central-1',
      allowedRegions: ['eu-central-1', 'eu-west-1', 'ap-northeast-1'],
      blockCrossBorderReplication: true,
      enforceRegionalKmsKeys: true,
      auditResidencyRouting: true,
      failClosedOnRegionMismatch: true,
    },
    defaultUpdatePatch: {
      status: 'SHARD_PINNED',
      blockCrossBorderReplication: true,
      shardingNote: 'Verified geo-pinned shard routing, regional KMS binding, and cross-border replication block',
    },
  },
  {
    id: 'R33-F72',
    name: 'Digital Seals, Hanko & Witness Blocks',
    summary:
      'Cryptographic corporate seals, traditional Hanko stamp overlays, and sequential witness attestation blocks with tamper-evident audit seals.',
    apiPath: '/api/v2/documenso/digital-seals-hanko-witness',
    aliasPath: '/api/v2/documenso/digital-seals-hanko-witness-blocks',
    defaultCreatePayload: {
      sealProfileName: 'digital-seals-hanko-witness-v1',
      enableCorporateSeal: true,
      enableHankoStamp: true,
      requireWitnessAttestation: true,
      minWitnessCount: 1,
      bindSealToDocumentDigest: true,
      supportedStampFormats: ['svg', 'png'],
    },
    defaultUpdatePatch: {
      status: 'SEAL_ACTIVE',
      requireWitnessAttestation: true,
      sealNote: 'Confirmed corporate seal binding, Hanko stamp rendering, and witness attestation sequence',
    },
  },
  {
    id: 'R33-F73',
    name: 'R03 Event-Driven CLM Workflow Bus',
    summary:
      'Idempotent event bus dispatching contract lifecycle transitions to downstream CRM, ERP, and webhook subscribers with dead-letter recovery.',
    apiPath: '/api/v2/documenso/clm-workflow-bus',
    aliasPath: '/api/v2/documenso/r03-event-driven-clm-workflow-bus',
    defaultCreatePayload: {
      busName: 'clm-workflow-bus-v1',
      subscribedEvents: ['envelope.sent', 'envelope.signed', 'envelope.completed', 'envelope.voided'],
      enableDeadLetterQueue: true,
      maxRetryAttempts: 5,
      requireSignedEventPayloads: true,
      preserveOrderingPerEnvelope: true,
      deliveryTimeoutMs: 10000,
    },
    defaultUpdatePatch: {
      status: 'BUS_STREAMING',
      enableDeadLetterQueue: true,
      busNote: 'Validated CLM event ordering, signed payload delivery, and dead-letter retry policy',
    },
  },
  {
    id: 'R33-F74',
    name: 'WCAG 2.2 AA Accessible Signing Flow',
    summary:
      'Accessible signing experience enforcing keyboard-only traversal, ARIA live announcements, high-contrast focus rings, and screen-reader field labels.',
    apiPath: '/api/v2/documenso/wcag-accessible-signing',
    aliasPath: '/api/v2/documenso/wcag-2-2-aa-accessible-signing-flow',
    defaultCreatePayload: {
      profileName: 'wcag-accessible-signing-v1',
      targetConformance: 'WCAG_2_2_AA',
      enforceKeyboardNavigation: true,
      enableAriaLiveAnnouncements: true,
      requireMinContrastRatio: 4.5,
      minTouchTargetPx: 44,
      supportHighContrastMode: true,
    },
    defaultUpdatePatch: {
      status: 'A11Y_VERIFIED',
      enforceKeyboardNavigation: true,
      a11yNote: 'Verified keyboard-only signing flow, ARIA live updates, contrast ratios, and target sizes',
    },
  },
  {
    id: 'R33-F75',
    name: 'Multi-Language Signer UX (45 Locales)',
    summary:
      'Localized signing interface covering 45 locales with RTL layout mirroring, ICU date/number formatting, and locale-locked legal consent prompts.',
    apiPath: '/api/v2/documenso/multilanguage-signer-ux',
    aliasPath: '/api/v2/documenso/multi-language-signer-ux-45-locales',
    defaultCreatePayload: {
      localeProfileName: 'multilanguage-signer-ux-v1',
      defaultLocale: 'en',
      supportedLocaleCount: 45,
      enableRtlMirroring: true,
      fallbackLocale: 'en',
      preserveLegalConsentLocale: true,
      autoDetectBrowserLocale: true,
    },
    defaultUpdatePatch: {
      status: 'LOCALES_LIVE',
      enableRtlMirroring: true,
      localeNote: 'Confirmed 45-locale catalog readiness, RTL mirroring, and legal consent locale locking',
    },
  },
];

export type Batch15HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch15RequestOptions = {
  readonly method: Batch15HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch15Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch15UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch15Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch15Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch15Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch15Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch15Record[];
      readonly message: string;
    };

export type ParseBatch15ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch15Record | null {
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

export function generateIdempotencyKey(featureId: Batch15FeatureId): string {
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

export function buildBatch15RequestInit(options: Batch15RequestOptions): RequestInit {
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

export function parseBatch15UiState(input: ParseBatch15ResponseInput): Batch15UiState {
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

  const normalizedRecords: Batch15Record[] = [];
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
