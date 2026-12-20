export type Batch14FeatureId = 'R33-F66' | 'R33-F67' | 'R33-F68' | 'R33-F69' | 'R33-F70';

export type Batch14FeatureMetadata = {
  readonly id: Batch14FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_14_FEATURES: readonly Batch14FeatureMetadata[] = [
  {
    id: 'R33-F66',
    name: 'R22 ReBAC Org & Subsidiary Brand ACL',
    summary:
      'Relationship-based access control spanning parent orgs, subsidiaries, and brand workspaces with scoped inheritance and policy audits.',
    apiPath: '/api/v2/documenso/rebac-org-brand-acl',
    aliasPath: '/api/v2/documenso/r22-rebac-org-subsidiary-brand-acl',
    defaultCreatePayload: {
      policyName: 'rebac-org-brand-acl-v1',
      enforceSubsidiaryIsolation: true,
      allowBrandAssetInheritance: true,
      maxDelegationDepth: 3,
      requireExplicitCrossOrgGrant: true,
      auditRelationMutations: true,
      supportedRoles: ['org_admin', 'subsidiary_manager', 'brand_editor'],
    },
    defaultUpdatePatch: {
      status: 'ACL_ENFORCED',
      enforceSubsidiaryIsolation: true,
      aclNote: 'Verified ReBAC org/subsidiary inheritance boundaries and cross-org explicit grant rules',
    },
  },
  {
    id: 'R33-F67',
    name: 'Tamper-Evident Public Verify Portal',
    summary:
      'Zero-auth public verification portal checking SHA-256 document digests, Merkle audit chains, and signing certificate validity.',
    apiPath: '/api/v2/documenso/public-verify-portal',
    aliasPath: '/api/v2/documenso/tamper-evident-public-verify-portal',
    defaultCreatePayload: {
      portalName: 'public-verify-portal-v1',
      verifySha256Digest: true,
      verifyCertificateChain: true,
      exposeRedactedAuditTimeline: true,
      enableAbuseRateLimit: true,
      maxChecksPerMinute: 120,
      supportQrVerificationLink: true,
    },
    defaultUpdatePatch: {
      status: 'PORTAL_ACTIVE',
      verifySha256Digest: true,
      verifyNote: 'Confirmed public digest verification, certificate chain checks, and rate-limit protection',
    },
  },
  {
    id: 'R33-F68',
    name: 'MCP Server for Agentic Contracting',
    summary:
      'Model Context Protocol server exposing scoped contracting tools with human-in-the-loop approval gates, signed receipts, and audit trails.',
    apiPath: '/api/v2/documenso/mcp-agentic-contracting',
    aliasPath: '/api/v2/documenso/mcp-server-for-agentic-contracting',
    defaultCreatePayload: {
      serverName: 'mcp-agentic-contracting-v1',
      allowedTools: ['draft_envelope', 'inspect_clauses', 'request_signature'],
      requireHumanApprovalToSend: true,
      enforceScopedToolTokens: true,
      maxToolCallsPerSession: 50,
      recordSignedToolReceipts: true,
      redactPiiInToolLogs: true,
    },
    defaultUpdatePatch: {
      status: 'MCP_ENABLED',
      requireHumanApprovalToSend: true,
      mcpNote: 'Validated MCP tool allowlist, human-in-the-loop send gate, and signed execution receipts',
    },
  },
  {
    id: 'R33-F69',
    name: 'R07 Signing Funnel & Friction BI',
    summary:
      'Privacy-safe funnel analytics measuring open-to-sign conversion, field drop-off hotspots, device latency, and completion cohorts.',
    apiPath: '/api/v2/documenso/signing-funnel-friction-bi',
    aliasPath: '/api/v2/documenso/r07-signing-funnel-friction-bi',
    defaultCreatePayload: {
      dashboardName: 'signing-funnel-friction-bi-v1',
      trackedStages: ['sent', 'opened', 'field_started', 'signed', 'completed'],
      captureFieldDropoffMetrics: true,
      anonymizeSignerIdentifiers: true,
      cohortWindowDays: 30,
      alertOnDropoffSpikePct: 15,
      exportFormats: ['json', 'csv'],
    },
    defaultUpdatePatch: {
      status: 'BI_TRACKING',
      anonymizeSignerIdentifiers: true,
      biNote: 'Verified funnel stage tracking, signer anonymization, and drop-off spike alerting',
    },
  },
  {
    id: 'R33-F70',
    name: 'R25 Branded Mailer & Smart Reminders',
    summary:
      'White-label transactional email templates with DKIM alignment, timezone-aware reminder cadences, and automatic stop-on-sign rules.',
    apiPath: '/api/v2/documenso/branded-mailer-reminders',
    aliasPath: '/api/v2/documenso/r25-branded-mailer-smart-reminders',
    defaultCreatePayload: {
      mailerProfileName: 'branded-mailer-reminders-v1',
      requireDkimSpfAlignment: true,
      useRecipientTimezone: true,
      reminderCadenceHours: [24, 72, 168],
      maxRemindersPerRecipient: 4,
      stopImmediatelyOnSign: true,
      supportCustomBrandFooter: true,
    },
    defaultUpdatePatch: {
      status: 'MAILER_LIVE',
      stopImmediatelyOnSign: true,
      mailerNote: 'Confirmed DKIM/SPF alignment, timezone-aware cadence, and stop-on-sign suppression',
    },
  },
];

export type Batch14HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type Batch14RequestOptions = {
  readonly method: Batch14HttpMethod;
  readonly apiKey?: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
};

export type Batch14Record = {
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly auditChecksum: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
};

export type Batch14UiState =
  | {
      readonly kind: 'loading';
      readonly records: readonly Batch14Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'empty';
      readonly records: readonly Batch14Record[];
      readonly message: string;
    }
  | {
      readonly kind: 'degraded';
      readonly records: readonly Batch14Record[];
      readonly statusCode: number;
      readonly message: string;
      readonly retryAfterSeconds?: number;
    }
  | {
      readonly kind: 'error';
      readonly records: readonly Batch14Record[];
      readonly statusCode?: number;
      readonly message: string;
    }
  | {
      readonly kind: 'success';
      readonly records: readonly Batch14Record[];
      readonly message: string;
    };

export type ParseBatch14ResponseInput = {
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

function normalizeRecord(raw: unknown, index: number): Batch14Record | null {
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

export function generateIdempotencyKey(featureId: Batch14FeatureId): string {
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

export function buildBatch14RequestInit(options: Batch14RequestOptions): RequestInit {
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

export function parseBatch14UiState(input: ParseBatch14ResponseInput): Batch14UiState {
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

  const normalizedRecords: Batch14Record[] = [];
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
