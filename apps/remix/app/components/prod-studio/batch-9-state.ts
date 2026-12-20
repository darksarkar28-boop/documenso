export type Batch9FeatureId = 'R33-F41' | 'R33-F42' | 'R33-F43' | 'R33-F44' | 'R33-F45';

export type Batch9FeatureMetadata = {
  readonly id: Batch9FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_9_FEATURES: readonly Batch9FeatureMetadata[] = [
  {
    id: 'R33-F41',
    name: 'R01 Sign-Ready AcroForm Bridge',
    summary:
      'Bidirectional AcroForm field extraction, widget coordinate normalization, and sign-ready PDF preparation bridges.',
    apiPath: '/api/v2/documenso/acroform-bridge',
    aliasPath: '/api/v2/documenso/r01-sign-ready-acroform-bridge',
    defaultCreatePayload: {
      bridgeName: 'r01-acroform-bridge-v1',
      pdfSpecVersion: 'PDF-2.0',
      flattenStaticFields: false,
      preserveExistingAppearances: true,
      supportedFieldTypes: ['signature', 'text', 'checkbox', 'date'],
      maxFieldCount: 500,
      strictCoordinateValidation: true,
    },
    defaultUpdatePatch: {
      status: 'BRIDGE_VERIFIED',
      preserveExistingAppearances: true,
      bridgeNote: 'Validated AcroForm widget mapping and appearance stream preservation on sample packet',
    },
  },
  {
    id: 'R33-F42',
    name: 'PAdES-B-LTV & RFC 3161 Archival',
    summary:
      'Long-term validation PDF signatures with embedded OCSP/CRL revocation chains and RFC 3161 trusted timestamping.',
    apiPath: '/api/v2/documenso/pades-ltv-archival',
    aliasPath: '/api/v2/documenso/pades-b-ltv-rfc-3161-archival',
    defaultCreatePayload: {
      profileName: 'pades-b-ltv-tsa-2026',
      conformanceLevel: 'PAdES-B-LTV',
      tsaProtocol: 'RFC-3161',
      digestAlgorithm: 'SHA-256',
      embedOcspResponses: true,
      embedCrlFallback: true,
      retentionYears: 10,
    },
    defaultUpdatePatch: {
      status: 'ARCHIVAL_CERTIFIED',
      embedOcspResponses: true,
      archivalNote: 'Confirmed RFC 3161 timestamp token embedding and DSS revocation material completeness',
    },
  },
  {
    id: 'R33-F43',
    name: 'Multi-Provider eIDAS QES CSC v2',
    summary:
      'Cloud Signature Consortium v2 orchestration across qualified trust service providers for EU eIDAS QES signing.',
    apiPath: '/api/v2/documenso/eidas-qes-csc-v2',
    aliasPath: '/api/v2/documenso/multi-provider-eidas-qes-csc-v2',
    defaultCreatePayload: {
      connectorName: 'eu-eidas-qes-csc-v2-pool',
      protocolVersion: 'CSC-v2.0',
      assuranceLevel: 'QES',
      qualifiedProviders: ['qtsp-primary-eu', 'qtsp-failover-eu'],
      requireStrongCustomerAuth: true,
      hashOnlySigning: true,
      credentialTimeoutSeconds: 300,
    },
    defaultUpdatePatch: {
      status: 'QTSP_VERIFIED',
      requireStrongCustomerAuth: true,
      qtspNote: 'Verified CSC v2 credential authorization handshake and QTSP failover routing',
    },
  },
  {
    id: 'R33-F44',
    name: 'India Aadhaar eSign & DSC Token Hub',
    summary:
      'CCA-compliant Aadhaar eSign ESP gateway bindings and USB/PKCS#11 Class-3 DSC hardware token signing workflows.',
    apiPath: '/api/v2/documenso/aadhaar-dsc-hub',
    aliasPath: '/api/v2/documenso/india-aadhaar-esign-dsc-token-hub',
    defaultCreatePayload: {
      hubName: 'india-cca-aadhaar-dsc-hub',
      espVersion: 'eSign-v2.1',
      supportedModes: ['AADHAAR_OTP', 'AADHAAR_BIOMETRIC', 'DSC_CLASS3_TOKEN'],
      redactAadhaarVidInAudit: true,
      requireCcaTimestamp: true,
      callbackSignatureRequired: true,
      allowedRegions: ['ap-south-1'],
    },
    defaultUpdatePatch: {
      status: 'HUB_CERTIFIED',
      redactAadhaarVidInAudit: true,
      hubNote: 'Validated ESP XML signature check and tokenized audit redaction compliance',
    },
  },
  {
    id: 'R33-F45',
    name: 'BYO-HSM & CloudKMS Zero-Exfil Sign',
    summary:
      'Customer-managed HSM and CloudKMS digest signing connectors guaranteeing private keys never leave customer boundaries.',
    apiPath: '/api/v2/documenso/byo-hsm-zero-exfil',
    aliasPath: '/api/v2/documenso/byo-hsm-cloudkms-zero-exfil-sign',
    defaultCreatePayload: {
      connectorName: 'customer-hsm-zero-exfil-v1',
      keyCustodyMode: 'zero-exfiltration-digest-only',
      supportedBackends: ['pkcs11-hsm', 'cloud-kms-hsm', 'aws-kms-asymmetric'],
      signingAlgorithm: 'ECDSA_P256_SHA256',
      requireKeyAttestation: true,
      mutualTlsRequired: true,
      maxSignLatencyMs: 750,
    },
    defaultUpdatePatch: {
      status: 'CUSTODY_VERIFIED',
      requireKeyAttestation: true,
      hsmNote: 'Confirmed digest-only signing boundary and hardware attestation chain verification',
    },
  },
];

export type Batch9HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch9RequestOptions = {
  readonly method: Batch9HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch9Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch9UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch9Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch9Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch9Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch9Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch9Record[];
      readonly message: string;
    };

export type ParseBatch9ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch9Record | null {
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

export function generateIdempotencyKey(featureId: Batch9FeatureId): string {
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

export function buildBatch9RequestInit(options: Batch9RequestOptions): RequestInit {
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

export function parseBatch9UiState(input: ParseBatch9ResponseInput): Batch9UiState {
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

  const normalizedRecords: Batch9Record[] = [];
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
