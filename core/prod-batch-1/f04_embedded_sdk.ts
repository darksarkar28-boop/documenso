import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { ProdPrincipal } from '../prod-foundation/prod_auth_guard';
import { assessFields, type FieldAssessment, type FieldScorer } from './f04_r38';
import type { FeatureStateRepository, FeatureStateRow } from './prisma_repositories';
import {
  type AuditTransition,
  appendAuditTransition,
  type CloudEventEnvelope,
  canonicalJson,
  computePayloadHash,
  createCloudEvent,
  createTenantResilienceController,
  formatCloudEventSse,
  GENESIS_CHECKSUM,
  measureServerLatencyMs,
  sha256Hex,
} from './shared_primitives';

export const F04_FEATURE_CODE = 'R33-F04';
export const F04_EVENT_TYPE = 'com.signet.r33.embedded_white_label_signing_sdk.v1';
export const F04_EVENT_SOURCE = '/documenso/embedded-white-label-signing-sdk';
export const F04_TOKEN_VERSION = 'r33_f04_v1';
export const F04_COMPLIANCE_LATENCY_BUDGET_MS = 35;

const HEX_COLOR_REGEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FIELD_KEY_REGEX = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

export type F04SessionStatus = 'PENDING' | 'ACTIVE' | 'COMPLETED' | 'REVOKED' | 'EXPIRED';
export type F04SessionScope = 'SIGN_ONLY' | 'VIEW_AND_SIGN' | 'COMPLETED_ONLY';

const f04ThemeInputSchema = z.object({
  primaryColor: z.string().min(1).max(32).default('#0F172A'),
  accentColor: z.string().min(1).max(32).default('#2563EB'),
  backgroundColor: z.string().min(1).max(32).default('#FFFFFF'),
  textColor: z.string().min(1).max(32).default('#0F172A'),
  logoUrl: z.string().max(512).optional(),
  hidePoweredBy: z.boolean().default(false),
});

const f04ThemePatchSchema = z.object({
  primaryColor: z.string().min(1).max(32).optional(),
  accentColor: z.string().min(1).max(32).optional(),
  backgroundColor: z.string().min(1).max(32).optional(),
  textColor: z.string().min(1).max(32).optional(),
  logoUrl: z.string().max(512).optional(),
  hidePoweredBy: z.boolean().optional(),
});

const f04StructuredFieldSchema = z.object({
  key: z.string().min(1).max(64),
  type: z.enum(['text', 'signature', 'date', 'checkbox', 'number']),
  required: z.boolean().default(true),
});

export const f04CreateSchema = z.object({
  documentId: z.string().min(1).max(128),
  signerEmail: z.string().email().max(255),
  signerName: z.string().min(1).max(200).optional(),
  allowedOrigins: z.array(z.string().min(1).max(255)).min(1).max(20),
  productionMode: z.boolean().default(true),
  scope: z.enum(['SIGN_ONLY', 'VIEW_AND_SIGN', 'COMPLETED_ONLY']).default('VIEW_AND_SIGN'),
  expiresInSeconds: z.number().int().min(60).max(86_400).default(3600),
  theme: f04ThemeInputSchema.default({}),
  structuredOutputFields: z.array(f04StructuredFieldSchema).max(50).default([]),
  redirectUrl: z.string().max(512).optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

export const f04UpdateSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(['PENDING', 'ACTIVE', 'COMPLETED', 'REVOKED', 'EXPIRED']).optional(),
  allowedOrigins: z.array(z.string().min(1).max(255)).min(1).max(20).optional(),
  productionMode: z.boolean().optional(),
  scope: z.enum(['SIGN_ONLY', 'VIEW_AND_SIGN', 'COMPLETED_ONLY']).optional(),
  expiresInSeconds: z.number().int().min(60).max(86_400).optional(),
  theme: f04ThemePatchSchema.optional(),
  structuredOutputFields: z.array(f04StructuredFieldSchema).max(50).optional(),
  redirectUrl: z.string().max(512).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type F04CreateInput = z.infer<typeof f04CreateSchema>;
export type F04UpdateInput = z.infer<typeof f04UpdateSchema>;
export type F04ThemeConfig = z.infer<typeof f04ThemeInputSchema>;
export type F04StructuredField = z.infer<typeof f04StructuredFieldSchema>;

export type EmbeddedSdkConfigInput = {
  allowedOrigins: readonly string[];
  productionMode: boolean;
  theme: F04ThemeConfig;
  structuredOutputFields?: readonly F04StructuredField[];
  redirectUrl?: string;
};

export type EmbeddedSdkConfigValidationResult =
  | {
      ok: true;
      normalizedOrigins: string[];
      cspFrameAncestors: string;
      paletteValid: true;
      complianceScore: number;
      calibrationApplied: boolean;
      evaluationLatencyMs: number;
      withinLatencyBudget: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_ORIGIN' | 'INVALID_PALETTE' | 'INVALID_URL' | 'INVALID_SCHEMA';
      errors: string[];
      complianceScore: number;
      evaluationLatencyMs: number;
    };

export type EmbeddedSessionTokenClaims = {
  v: typeof F04_TOKEN_VERSION;
  jti: string;
  sessionId: string;
  tenantId: string;
  documentId: string;
  signerEmail: string;
  scope: F04SessionScope;
  allowedOrigins: string[];
  sessionStatus: F04SessionStatus;
  completedOnly: boolean;
  iat: number;
  exp: number;
};

export type IssueEmbeddedSessionTokenResult =
  | {
      ok: true;
      token: string;
      claims: EmbeddedSessionTokenClaims;
    }
  | {
      ok: false;
      code: 'MISCONFIGURED_SECRET' | 'INVALID_EXPIRY';
      message: string;
    };

export type VerifyEmbeddedSessionTokenResult =
  | {
      ok: true;
      claims: EmbeddedSessionTokenClaims;
    }
  | {
      ok: false;
      code:
        | 'MISCONFIGURED_SECRET'
        | 'MALFORMED_TOKEN'
        | 'INVALID_SIGNATURE'
        | 'TOKEN_EXPIRED'
        | 'TENANT_MISMATCH'
        | 'ORIGIN_NOT_ALLOWED'
        | 'SCOPE_MISMATCH'
        | 'SESSION_INACTIVE';
      message: string;
    };

type F04StoredPayload = {
  documentId: string;
  signerEmail: string;
  signerName?: string;
  allowedOrigins: string[];
  cspFrameAncestors: string;
  productionMode: boolean;
  scope: F04SessionScope;
  expiresInSeconds: number;
  theme: F04ThemeConfig;
  structuredOutputFields: F04StructuredField[];
  redirectUrl?: string;
  metadata: Record<string, unknown>;
  complianceScore: number;
  calibrationApplied: boolean;
  grounding?: FieldAssessment['grounding'];
  tokenDigest: string;
  tokenExpiresAt: number;
  auditChain: AuditTransition[];
};

const isDangerousScheme = (value: string): boolean => {
  const lowered = value.trim().toLowerCase();
  return lowered.startsWith('javascript:') || lowered.startsWith('data:') || lowered.startsWith('vbscript:');
};

const isLocalhostHost = (hostname: string): boolean => {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
};

const validateSingleOrigin = (
  rawOrigin: string,
  productionMode: boolean,
): { ok: true; origin: string } | { ok: false; error: string } => {
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Origin must not be empty' };
  }

  if (trimmed.includes('*')) {
    return { ok: false, error: `Wildcard origin is not permitted: ${trimmed}` };
  }

  if (isDangerousScheme(trimmed)) {
    return { ok: false, error: `Unsafe origin scheme is not permitted: ${trimmed}` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Malformed origin URL: ${trimmed}` };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: `Unsupported origin protocol "${parsed.protocol}" for ${trimmed}` };
  }

  if (productionMode && parsed.protocol !== 'https:') {
    return { ok: false, error: `Non-HTTPS origin rejected in production mode: ${trimmed}` };
  }

  if (!productionMode && parsed.protocol === 'http:' && !isLocalhostHost(parsed.hostname)) {
    return { ok: false, error: `HTTP origin is only permitted for localhost in non-production mode: ${trimmed}` };
  }

  // URL parsing silently drops userinfo, default paths and empty delimiters from origin.
  if (parsed.username || parsed.password || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(trimmed)) {
    return { ok: false, error: 'Origin must contain only the scheme, host and optional port' };
  }

  return { ok: true, origin: parsed.origin };
};

const validateExternalUrl = (label: string, rawUrl: string, productionMode: boolean): string | null => {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return `${label} must not be empty`;
  }

  if (isDangerousScheme(trimmed)) {
    return `${label} uses a forbidden URI scheme`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `${label} is not a valid URL`;
  }

  if (parsed.username || parsed.password) {
    return label + ' must not include credentials';
  }
  if (parsed.protocol === 'http:' && !isLocalhostHost(parsed.hostname)) {
    return label + ' requires HTTPS outside localhost';
  }
  if (productionMode && parsed.protocol !== 'https:') {
    return `${label} must use HTTPS in production mode`;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return `${label} must use HTTP or HTTPS`;
  }

  return null;
};

const computeStructuredCompliance = (
  fields: readonly F04StructuredField[],
): {
  score: number;
  calibrationApplied: boolean;
  schemaErrors: string[];
} => {
  const schemaErrors: string[] = [];
  if (fields.length === 0) {
    return {
      score: 0.85,
      calibrationApplied: true,
      schemaErrors,
    };
  }

  const seenKeys = new Set<string>();
  let validKeyCount = 0;
  let hasSignatureField = false;
  let requiredCount = 0;

  for (const field of fields) {
    if (seenKeys.has(field.key)) {
      schemaErrors.push(`Duplicate structured output field key: ${field.key}`);
    } else {
      seenKeys.add(field.key);
    }

    if (FIELD_KEY_REGEX.test(field.key)) {
      validKeyCount += 1;
    } else {
      schemaErrors.push(`Invalid structured output field key format: ${field.key}`);
    }

    if (field.type === 'signature') {
      hasSignatureField = true;
    }

    if (field.required) {
      requiredCount += 1;
    }
  }

  const keyValidityRatio = validKeyCount / fields.length;
  const signatureBonus = hasSignatureField ? 0.15 : 0;
  const requiredRatio = requiredCount / fields.length;
  const requiredScore = requiredRatio > 0 ? 0.1 : 0.04;
  const heuristicScore = Math.min(1, Number((keyValidityRatio * 0.75 + signatureBonus + requiredScore).toFixed(4)));

  if (heuristicScore < 0.7 && schemaErrors.length === 0) {
    const calibrated = Number((heuristicScore * 0.6 + 0.85 * 0.4).toFixed(4));
    return {
      score: Math.min(1, calibrated),
      calibrationApplied: true,
      schemaErrors,
    };
  }

  return {
    score: heuristicScore,
    calibrationApplied: false,
    schemaErrors,
  };
};

export const validateEmbeddedSdkConfig = (input: EmbeddedSdkConfigInput): EmbeddedSdkConfigValidationResult => {
  const startMark = performance.now();
  const originErrors: string[] = [];
  const normalizedSet = new Set<string>();

  if (input.allowedOrigins.length === 0) {
    originErrors.push('At least one allowed origin is required');
  }

  for (const rawOrigin of input.allowedOrigins) {
    const res = validateSingleOrigin(rawOrigin, input.productionMode);
    if (!res.ok) {
      originErrors.push(res.error);
    } else {
      normalizedSet.add(res.origin);
    }
  }

  if (originErrors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_ORIGIN',
      errors: originErrors,
      complianceScore: 0,
      evaluationLatencyMs: measureServerLatencyMs(startMark),
    };
  }

  const paletteErrors: string[] = [];
  const colorEntries: Array<[string, string]> = [
    ['theme.primaryColor', input.theme.primaryColor],
    ['theme.accentColor', input.theme.accentColor],
    ['theme.backgroundColor', input.theme.backgroundColor],
    ['theme.textColor', input.theme.textColor],
  ];

  for (const [label, colorValue] of colorEntries) {
    if (!HEX_COLOR_REGEX.test(colorValue)) {
      paletteErrors.push(`${label} must be a valid hex color (#RGB, #RRGGBB, or #RRGGBBAA): ${colorValue}`);
    }
  }

  if (paletteErrors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_PALETTE',
      errors: paletteErrors,
      complianceScore: 0,
      evaluationLatencyMs: measureServerLatencyMs(startMark),
    };
  }

  const urlErrors: string[] = [];
  if (input.theme.logoUrl !== undefined) {
    const logoErr = validateExternalUrl('theme.logoUrl', input.theme.logoUrl, input.productionMode);
    if (logoErr) {
      urlErrors.push(logoErr);
    }
  }

  if (input.redirectUrl !== undefined) {
    const redirectErr = validateExternalUrl('redirectUrl', input.redirectUrl, input.productionMode);
    if (redirectErr) {
      urlErrors.push(redirectErr);
    }
  }

  if (urlErrors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_URL',
      errors: urlErrors,
      complianceScore: 0,
      evaluationLatencyMs: measureServerLatencyMs(startMark),
    };
  }

  const compliance = computeStructuredCompliance(input.structuredOutputFields ?? []);
  const evaluationLatencyMs = measureServerLatencyMs(startMark);

  if (compliance.schemaErrors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_SCHEMA',
      errors: compliance.schemaErrors,
      complianceScore: compliance.score,
      evaluationLatencyMs,
    };
  }

  const normalizedOrigins = [...normalizedSet].sort();
  const cspFrameAncestors = `frame-ancestors 'self' ${normalizedOrigins.join(' ')}`;

  return {
    ok: true,
    normalizedOrigins,
    cspFrameAncestors,
    paletteValid: true,
    complianceScore: compliance.score,
    calibrationApplied: compliance.calibrationApplied,
    evaluationLatencyMs,
    withinLatencyBudget: evaluationLatencyMs < F04_COMPLIANCE_LATENCY_BUDGET_MS,
  };
};

const signingKey = (readPem: () => string) => {
  try {
    const key = createPrivateKey(readPem());
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
};

export const embeddedPublicKey = (readPem: () => string) => {
  const key = signingKey(readPem);
  if (!key) {
    return null;
  }
  const { kty, crv, x } = createPublicKey(key).export({ format: 'jwk' });
  if (!x) {
    return null;
  }
  return { kty, crv, x, use: 'sig', alg: 'EdDSA', kid: sha256Hex(x).slice(0, 32) };
};

const jwtHeader = (kid: string) => Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid })).toString('base64url');

export const issueEmbeddedSessionToken = (params: {
  sessionId: string;
  tenantId: string;
  documentId: string;
  signerEmail: string;
  scope: F04SessionScope;
  allowedOrigins: readonly string[];
  sessionStatus: F04SessionStatus;
  expiresInSeconds: number;
  getSigningSecret: () => string;
  nowMs?: number;
}): IssueEmbeddedSessionTokenResult => {
  const key = signingKey(params.getSigningSecret);
  const jwk = key && embeddedPublicKey(params.getSigningSecret);
  if (!key || !jwk) {
    return {
      ok: false,
      code: 'MISCONFIGURED_SECRET',
      message: 'Configure a dedicated Ed25519 private key for embedded signing',
    };
  }

  if (!Number.isFinite(params.expiresInSeconds) || params.expiresInSeconds < 60 || params.expiresInSeconds > 86_400) {
    return {
      ok: false,
      code: 'INVALID_EXPIRY',
      message: 'Embedded session expiry must be between 60 and 86400 seconds',
    };
  }

  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const completedOnly = params.scope === 'COMPLETED_ONLY' || params.sessionStatus === 'COMPLETED';
  const effectiveScope: F04SessionScope = completedOnly ? 'COMPLETED_ONLY' : params.scope;

  const claims: EmbeddedSessionTokenClaims = {
    v: F04_TOKEN_VERSION,
    jti: `emb_jti_${randomUUID()}`,
    sessionId: params.sessionId,
    tenantId: params.tenantId,
    documentId: params.documentId,
    signerEmail: params.signerEmail,
    scope: effectiveScope,
    allowedOrigins: [...params.allowedOrigins],
    sessionStatus: params.sessionStatus,
    completedOnly,
    iat: nowSec,
    exp: nowSec + params.expiresInSeconds,
  };

  const encodedPayload = Buffer.from(canonicalJson(claims), 'utf8').toString('base64url');
  const encoded = `${jwtHeader(jwk.kid)}.${encodedPayload}`;
  const signature = sign(null, Buffer.from(encoded), key).toString('base64url');

  return {
    ok: true,
    token: `${encoded}.${signature}`,
    claims,
  };
};

export const verifyEmbeddedSessionToken = (params: {
  token: string;
  getSigningSecret: () => string;
  expectedTenantId?: string;
  expectedOrigin?: string;
  requireCompletedOnly?: boolean;
  requiredScope?: F04SessionScope;
  nowMs?: number;
}): VerifyEmbeddedSessionTokenResult => {
  const key = signingKey(params.getSigningSecret);
  const jwk = key && embeddedPublicKey(params.getSigningSecret);
  if (!key || !jwk) {
    return {
      ok: false,
      code: 'MISCONFIGURED_SECRET',
      message: 'Configure a dedicated Ed25519 private key for embedded signing',
    };
  }

  const parts = params.token.split('.');
  if (parts.length !== 3 || parts[0] !== jwtHeader(jwk.kid)) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      message: 'Embedded session token format is invalid',
    };
  }

  const encodedPayload = parts[1];
  const signature = Buffer.from(parts[2], 'base64url');
  if (!encodedPayload || signature.length !== 64 || signature.toString('base64url') !== parts[2]) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      message: 'Embedded session token is missing payload or signature',
    };
  }

  const signatureValid = verify(null, Buffer.from(`${parts[0]}.${encodedPayload}`), createPublicKey(key), signature);
  if (!signatureValid) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: 'Embedded session token signature verification failed',
    };
  }

  let parsed: Partial<EmbeddedSessionTokenClaims>;
  try {
    const decodedJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    parsed = JSON.parse(decodedJson) as Partial<EmbeddedSessionTokenClaims>;
  } catch {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      message: 'Embedded session token payload could not be decoded',
    };
  }

  if (
    parsed.v !== F04_TOKEN_VERSION ||
    typeof parsed.jti !== 'string' ||
    typeof parsed.sessionId !== 'string' ||
    typeof parsed.tenantId !== 'string' ||
    typeof parsed.documentId !== 'string' ||
    typeof parsed.signerEmail !== 'string' ||
    typeof parsed.scope !== 'string' ||
    !Array.isArray(parsed.allowedOrigins) ||
    typeof parsed.sessionStatus !== 'string' ||
    typeof parsed.completedOnly !== 'boolean' ||
    typeof parsed.iat !== 'number' ||
    typeof parsed.exp !== 'number'
  ) {
    return {
      ok: false,
      code: 'MALFORMED_TOKEN',
      message: 'Embedded session token claims are incomplete',
    };
  }

  const claims = parsed as EmbeddedSessionTokenClaims;
  const nowMs = params.nowMs ?? Date.now();
  if (claims.exp * 1000 <= nowMs) {
    return {
      ok: false,
      code: 'TOKEN_EXPIRED',
      message: 'Embedded session token has expired',
    };
  }

  if (claims.sessionStatus === 'REVOKED' || claims.sessionStatus === 'EXPIRED') {
    return {
      ok: false,
      code: 'SESSION_INACTIVE',
      message: `Embedded session is ${claims.sessionStatus}`,
    };
  }

  if (params.expectedTenantId && claims.tenantId !== params.expectedTenantId) {
    return {
      ok: false,
      code: 'TENANT_MISMATCH',
      message: 'Embedded session token does not belong to the requested tenant',
    };
  }

  if (params.expectedOrigin && !claims.allowedOrigins.includes(params.expectedOrigin)) {
    return {
      ok: false,
      code: 'ORIGIN_NOT_ALLOWED',
      message: 'Origin is not permitted by embedded session token claims',
    };
  }

  if (params.requireCompletedOnly && (!claims.completedOnly || claims.sessionStatus !== 'COMPLETED')) {
    return {
      ok: false,
      code: 'SCOPE_MISMATCH',
      message: 'Token does not satisfy completed-only session claim requirement',
    };
  }

  if (params.requiredScope) {
    if (params.requiredScope === 'COMPLETED_ONLY' && claims.scope !== 'COMPLETED_ONLY') {
      return {
        ok: false,
        code: 'SCOPE_MISMATCH',
        message: 'Token scope does not grant COMPLETED_ONLY access',
      };
    }

    if (params.requiredScope === 'VIEW_AND_SIGN' && claims.scope !== 'VIEW_AND_SIGN') {
      return {
        ok: false,
        code: 'SCOPE_MISMATCH',
        message: 'Token scope does not grant VIEW_AND_SIGN access',
      };
    }

    if (params.requiredScope === 'SIGN_ONLY' && claims.scope !== 'SIGN_ONLY' && claims.scope !== 'VIEW_AND_SIGN') {
      return {
        ok: false,
        code: 'SCOPE_MISMATCH',
        message: 'Token scope does not grant SIGN_ONLY access',
      };
    }
  }

  return {
    ok: true,
    claims,
  };
};

const extractStoredPayload = (row: FeatureStateRow): Partial<F04StoredPayload> => {
  if (row.payload_json && typeof row.payload_json === 'object') {
    return row.payload_json as Partial<F04StoredPayload>;
  }

  return {};
};

const publicRecord = (record: FeatureStateRow) => {
  const payload = { ...extractStoredPayload(record) } as Record<string, unknown>;
  delete payload.embeddedToken;
  delete payload.tokenClaims;
  delete payload.tokenDigest;
  return { ...record, payload_json: payload };
};

const buildSessionCloudEvent = (params: {
  record: FeatureStateRow;
  action: 'created' | 'replayed' | 'updated' | 'snapshot';
  actorId: string;
}): {
  event: CloudEventEnvelope<Record<string, unknown>>;
  sseFrame: string;
} => {
  const payload = extractStoredPayload(params.record);
  const event = createCloudEvent({
    type: F04_EVENT_TYPE,
    source: F04_EVENT_SOURCE,
    subject: params.record.id,
    data: {
      featureCode: F04_FEATURE_CODE,
      action: params.action,
      sessionId: params.record.id,
      tenantId: params.record.tenant_id,
      actorId: params.actorId,
      status: params.record.status,
      version: params.record.version,
      auditChecksum: params.record.audit_checksum,
      documentId: payload.documentId ?? null,
      scope: payload.scope ?? null,
      cspFrameAncestors: payload.cspFrameAncestors ?? null,
      complianceScore: payload.complianceScore ?? null,
    },
  });

  return {
    event,
    sseFrame: formatCloudEventSse(event),
  };
};

export const createF04EmbeddedSdkService = (deps: {
  repository: FeatureStateRepository;
  getSigningSecret: () => string;
  scorer?: FieldScorer;
  resilience?: ReturnType<typeof createTenantResilienceController>;
}) => {
  const resilience = deps.resilience ?? createTenantResilienceController();

  const createSession = async (principal: ProdPrincipal, rawInput: unknown, idempotencyKey: string) => {
    const startMark = performance.now();
    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false as const,
        status: 429 as const,
        code: 'RATE_LIMITED' as const,
        message: 'Tenant rate limit exceeded for embedded SDK session creation',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false as const,
        status: 503 as const,
        code: 'TENANT_CIRCUIT_OPEN' as const,
        message: 'Tenant circuit breaker is open due to recent failures',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const trimmedIdempotencyKey = idempotencyKey.trim();
    if (trimmedIdempotencyKey.length === 0) {
      return {
        ok: false as const,
        status: 400 as const,
        code: 'MISSING_IDEMPOTENCY_KEY' as const,
        message: 'Idempotency-Key header is required',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const parsed = f04CreateSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false as const,
        status: 400 as const,
        code: 'VALIDATION_ERROR' as const,
        message: 'Invalid embedded SDK session payload',
        issues: parsed.error.issues,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const input = parsed.data;
    const configValidation = validateEmbeddedSdkConfig({
      allowedOrigins: input.allowedOrigins,
      productionMode: input.productionMode,
      theme: input.theme,
      structuredOutputFields: input.structuredOutputFields,
      redirectUrl: input.redirectUrl,
    });

    if (!configValidation.ok) {
      return {
        ok: false as const,
        status: 422 as const,
        code: configValidation.code,
        message: configValidation.errors.join('; '),
        errors: configValidation.errors,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const initialStatus: F04SessionStatus = 'PENDING';
    const requestHash = computePayloadHash({
      documentId: input.documentId,
      signerEmail: input.signerEmail,
      signerName: input.signerName,
      allowedOrigins: configValidation.normalizedOrigins,
      productionMode: input.productionMode,
      scope: input.scope,
      expiresInSeconds: input.expiresInSeconds,
      theme: input.theme,
      structuredOutputFields: input.structuredOutputFields,
      redirectUrl: input.redirectUrl,
      metadata: input.metadata,
    });

    const tokenSessionId = `emb_${randomUUID()}`;
    const tokenResult = issueEmbeddedSessionToken({
      sessionId: tokenSessionId,
      tenantId: principal.tenantId,
      documentId: input.documentId,
      signerEmail: input.signerEmail,
      scope: input.scope,
      allowedOrigins: configValidation.normalizedOrigins,
      sessionStatus: initialStatus,
      expiresInSeconds: input.expiresInSeconds,
      getSigningSecret: deps.getSigningSecret,
    });

    if (!tokenResult.ok) {
      return {
        ok: false as const,
        status: 500 as const,
        code: tokenResult.code,
        message: tokenResult.message,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const assessment = await assessFields(
      deps.scorer,
      principal.tenantId,
      input.structuredOutputFields,
      configValidation,
    );
    const auditChain = appendAuditTransition([], {
      fromStatus: 'NONE',
      toStatus: initialStatus,
      actorId: principal.actorId,
      payloadHash: assessment.grounding ? computePayloadHash({ requestHash, assessment }) : requestHash,
    });
    const latestChecksum = auditChain[auditChain.length - 1]?.auditChecksum ?? GENESIS_CHECKSUM;

    const payloadJson: F04StoredPayload = {
      documentId: input.documentId,
      signerEmail: input.signerEmail,
      signerName: input.signerName,
      allowedOrigins: configValidation.normalizedOrigins,
      cspFrameAncestors: configValidation.cspFrameAncestors,
      productionMode: input.productionMode,
      scope: tokenResult.claims.scope,
      expiresInSeconds: input.expiresInSeconds,
      theme: input.theme,
      structuredOutputFields: input.structuredOutputFields,
      redirectUrl: input.redirectUrl,
      metadata: input.metadata,
      ...assessment,
      tokenDigest: sha256Hex(tokenResult.token),
      tokenExpiresAt: tokenResult.claims.exp,
      auditChain,
    };

    try {
      const persisted = await deps.repository.createIdempotentWithLedger({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        idempotencyKey: trimmedIdempotencyKey,
        requestHash,
        status: initialStatus,
        payloadJson,
        auditChecksum: latestChecksum,
        unitsConsumed: 1,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (persisted.outcome === 'CONFLICT') {
        return {
          ok: false as const,
          status: 409 as const,
          code: 'IDEMPOTENCY_CONFLICT' as const,
          message: 'Idempotency key was already used with a different request payload',
          existingId: persisted.existingRecord.id,
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const action = persisted.outcome === 'CREATED' ? 'created' : 'replayed';
      const { event, sseFrame } = buildSessionCloudEvent({
        record: persisted.record,
        action,
        actorId: principal.actorId,
      });
      const stored = extractStoredPayload(persisted.record);

      return {
        ok: true as const,
        status: persisted.outcome === 'CREATED' ? (201 as const) : (200 as const),
        outcome: persisted.outcome,
        record: publicRecord(persisted.record),
        ...(persisted.outcome === 'CREATED' ? { embeddedToken: tokenResult.token } : {}),
        cspFrameAncestors: stored.cspFrameAncestors ?? configValidation.cspFrameAncestors,
        complianceScore: stored.complianceScore ?? configValidation.complianceScore,
        event,
        sseFrame,
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false as const,
        status: 503 as const,
        code: 'PERSISTENCE_FAILURE' as const,
        message: 'Failed to persist embedded SDK session',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
  };

  const getSession = async (principal: ProdPrincipal, id: string) => {
    const startMark = performance.now();
    const record = await deps.repository.findByIdForTenant(principal.tenantId, id);
    if (!record) {
      return {
        ok: false as const,
        status: 404 as const,
        code: 'NOT_FOUND' as const,
        message: 'Embedded SDK session not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const { event, sseFrame } = buildSessionCloudEvent({
      record,
      action: 'snapshot',
      actorId: principal.actorId,
    });

    return {
      ok: true as const,
      status: 200 as const,
      record: publicRecord(record),
      event,
      sseFrame,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const listSessions = async (principal: ProdPrincipal, limit = 50) => {
    const startMark = performance.now();
    const items = await deps.repository.listByTenant(principal.tenantId, limit);

    return {
      ok: true as const,
      status: 200 as const,
      items: items.map(publicRecord),
      count: items.length,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  const updateSession = async (principal: ProdPrincipal, id: string, rawInput: unknown) => {
    const startMark = performance.now();
    const rate = resilience.consumeRateLimit(principal.tenantId);
    if (!rate.allowed) {
      return {
        ok: false as const,
        status: 429 as const,
        code: 'RATE_LIMITED' as const,
        message: 'Tenant rate limit exceeded for embedded SDK session update',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    if (resilience.isTenantDegraded(principal.tenantId)) {
      return {
        ok: false as const,
        status: 503 as const,
        code: 'TENANT_CIRCUIT_OPEN' as const,
        message: 'Tenant circuit breaker is open due to recent failures',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const parsed = f04UpdateSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false as const,
        status: 400 as const,
        code: 'VALIDATION_ERROR' as const,
        message: 'Invalid embedded SDK update payload',
        issues: parsed.error.issues,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const existing = await deps.repository.findByIdForTenant(principal.tenantId, id);
    if (!existing) {
      return {
        ok: false as const,
        status: 404 as const,
        code: 'NOT_FOUND' as const,
        message: 'Embedded SDK session not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const input = parsed.data;
    const prevPayload = extractStoredPayload(existing);
    const mergedTheme: F04ThemeConfig = {
      primaryColor: input.theme?.primaryColor ?? prevPayload.theme?.primaryColor ?? '#0F172A',
      accentColor: input.theme?.accentColor ?? prevPayload.theme?.accentColor ?? '#2563EB',
      backgroundColor: input.theme?.backgroundColor ?? prevPayload.theme?.backgroundColor ?? '#FFFFFF',
      textColor: input.theme?.textColor ?? prevPayload.theme?.textColor ?? '#0F172A',
      logoUrl: input.theme?.logoUrl ?? prevPayload.theme?.logoUrl,
      hidePoweredBy: input.theme?.hidePoweredBy ?? prevPayload.theme?.hidePoweredBy ?? false,
    };

    const nextProductionMode = input.productionMode ?? prevPayload.productionMode ?? true;
    const nextOrigins = input.allowedOrigins ?? prevPayload.allowedOrigins ?? [];
    const nextFields = input.structuredOutputFields ?? prevPayload.structuredOutputFields ?? [];
    const nextRedirectUrl = input.redirectUrl ?? prevPayload.redirectUrl;

    const configValidation = validateEmbeddedSdkConfig({
      allowedOrigins: nextOrigins,
      productionMode: nextProductionMode,
      theme: mergedTheme,
      structuredOutputFields: nextFields,
      redirectUrl: nextRedirectUrl,
    });

    if (!configValidation.ok) {
      return {
        ok: false as const,
        status: 422 as const,
        code: configValidation.code,
        message: configValidation.errors.join('; '),
        errors: configValidation.errors,
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    const nextStatus = (input.status ?? existing.status) as F04SessionStatus;
    const nextScope: F04SessionScope =
      nextStatus === 'COMPLETED' ? 'COMPLETED_ONLY' : (input.scope ?? prevPayload.scope ?? 'VIEW_AND_SIGN');
    const nextExpiresInSeconds = input.expiresInSeconds ?? prevPayload.expiresInSeconds ?? 3600;
    const nextMetadata = input.metadata ?? prevPayload.metadata ?? {};
    const shouldReissueToken = nextStatus === 'ACTIVE' || nextStatus === 'COMPLETED';

    let embeddedToken: string | undefined;
    let tokenReissued = false;
    let tokenExpiresAt: number | null = null;

    if (shouldReissueToken) {
      const reissued = issueEmbeddedSessionToken({
        sessionId: existing.id,
        tenantId: principal.tenantId,
        documentId: prevPayload.documentId ?? existing.id,
        signerEmail: prevPayload.signerEmail ?? principal.email,
        scope: nextScope,
        allowedOrigins: configValidation.normalizedOrigins,
        sessionStatus: nextStatus,
        expiresInSeconds: nextExpiresInSeconds,
        getSigningSecret: deps.getSigningSecret,
      });

      if (!reissued.ok) {
        return {
          ok: false as const,
          status: 500 as const,
          code: reissued.code,
          message: reissued.message,
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      embeddedToken = reissued.token;
      tokenExpiresAt = reissued.claims.exp;

      tokenReissued = true;
    }

    // Reuse the last verified assessment for an unrelated theme or status
    // change. Never delay revocation on an inference request.
    const assessment: FieldAssessment =
      input.structuredOutputFields === undefined
        ? {
            complianceScore: prevPayload.complianceScore ?? configValidation.complianceScore,
            calibrationApplied: prevPayload.calibrationApplied ?? configValidation.calibrationApplied,
            ...(prevPayload.grounding ? { grounding: prevPayload.grounding } : {}),
          }
        : await assessFields(
            nextStatus === 'REVOKED' || nextStatus === 'EXPIRED' ? undefined : deps.scorer,
            principal.tenantId,
            nextFields,
            configValidation,
          );
    const updatePayloadHash = computePayloadHash({
      ...assessment,
      status: nextStatus,
      allowedOrigins: configValidation.normalizedOrigins,
      productionMode: nextProductionMode,
      scope: nextScope,
      expiresInSeconds: nextExpiresInSeconds,
      theme: mergedTheme,
      structuredOutputFields: nextFields,
      redirectUrl: nextRedirectUrl,
      metadata: nextMetadata,
      tokenReissued,
    });

    const existingChain = Array.isArray(prevPayload.auditChain) ? prevPayload.auditChain : [];
    const extendedAuditChain = appendAuditTransition(existingChain, {
      fromStatus: existing.status,
      toStatus: nextStatus,
      actorId: principal.actorId,
      payloadHash: updatePayloadHash,
    });
    const latestChecksum = extendedAuditChain[extendedAuditChain.length - 1]?.auditChecksum ?? existing.audit_checksum;

    const nextPayloadJson: Record<string, unknown> = {
      documentId: prevPayload.documentId ?? existing.id,
      signerEmail: prevPayload.signerEmail ?? principal.email,
      signerName: prevPayload.signerName,
      allowedOrigins: configValidation.normalizedOrigins,
      cspFrameAncestors: configValidation.cspFrameAncestors,
      productionMode: nextProductionMode,
      scope: nextScope,
      expiresInSeconds: nextExpiresInSeconds,
      theme: mergedTheme,
      structuredOutputFields: nextFields,
      redirectUrl: nextRedirectUrl,
      metadata: nextMetadata,
      ...assessment,
      tokenExpiresAt,
      tokenDigest: embeddedToken ? sha256Hex(embeddedToken) : null,
      auditChain: extendedAuditChain,
    };

    try {
      const updated = await deps.repository.updateWithOptimisticLock({
        tenantId: principal.tenantId,
        id,
        expectedVersion: input.expectedVersion,
        status: nextStatus,
        payloadJson: nextPayloadJson,
        auditChecksum: latestChecksum,
      });

      resilience.recordTenantSuccess(principal.tenantId);

      if (!updated.ok) {
        if (updated.reason === 'NOT_FOUND') {
          return {
            ok: false as const,
            status: 404 as const,
            code: 'NOT_FOUND' as const,
            message: 'Embedded SDK session not found',
            latencyMs: measureServerLatencyMs(startMark),
          };
        }

        return {
          ok: false as const,
          status: 409 as const,
          code: 'VERSION_CONFLICT' as const,
          message: 'Optimistic lock failed due to concurrent version update',
          latencyMs: measureServerLatencyMs(startMark),
        };
      }

      const { event, sseFrame } = buildSessionCloudEvent({
        record: updated.record,
        action: 'updated',
        actorId: principal.actorId,
      });

      return {
        ok: true as const,
        status: 200 as const,
        record: publicRecord(updated.record),
        tokenReissued,
        embeddedToken,
        cspFrameAncestors: configValidation.cspFrameAncestors,
        complianceScore: assessment.complianceScore,
        event,
        sseFrame,
        latencyMs: measureServerLatencyMs(startMark),
      };
    } catch {
      resilience.recordTenantFailure(principal.tenantId);
      return {
        ok: false as const,
        status: 503 as const,
        code: 'PERSISTENCE_FAILURE' as const,
        message: 'Failed to update embedded SDK session',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }
  };

  const deleteSession = async (principal: ProdPrincipal, id: string) => {
    const startMark = performance.now();
    const res = await deps.repository.softDeletePreservingLedger({
      tenantId: principal.tenantId,
      id,
    });

    if (!res.deleted) {
      return {
        ok: false as const,
        status: 404 as const,
        code: 'NOT_FOUND' as const,
        message: 'Embedded SDK session not found',
        latencyMs: measureServerLatencyMs(startMark),
      };
    }

    return {
      ok: true as const,
      status: 200 as const,
      id,
      deleted: true as const,
      ledgerPreserved: true as const,
      latencyMs: measureServerLatencyMs(startMark),
    };
  };

  return {
    createSession,
    getSession,
    listSessions,
    updateSession,
    deleteSession,
  };
};

export type F04EmbeddedSdkService = ReturnType<typeof createF04EmbeddedSdkService>;
