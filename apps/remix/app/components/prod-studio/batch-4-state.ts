import { SDK_SCHEMA_SHA256 } from '../../../../../core/prod-batch-4/f16_contract';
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
    summary:
      'Manage keys for the v1 grant discovery API. The key appears once. Rotation retires the previous key immediately.',
    apiPath: '/api/v2/documenso/sdk-api-grants',
    aliasPath: '/api/v2/documenso/frozen-v1-0-openapi-grpc-typed-client-sdks',
    defaultCreatePayload: {
      grantName: 'grant-name-01',
      rateLimitPerMin: 10,
      sdkLanguage: 'typescript',
      scopes: ['contract:read'],
      openApiSchemaSha256: SDK_SCHEMA_SHA256,
    },
    defaultUpdatePatch: { status: 'ROTATING' },
  },
  {
    id: 'R33-F17',
    name: 'Postgres & Object Store Partitioning & Backup',
    summary:
      'Review partition placement and check retained backup versions before archiving. Catalog changes do not run database migrations.',
    apiPath: '/api/v2/documenso/storage-partitions',
    aliasPath: '/api/v2/documenso/postgres-object-store-partitioning-backup',
    defaultCreatePayload: {
      tableName: 'envelopes',
      timeBucketIsoMonth: '2027-01',
      objectStoreBucket: 'object-store-bucket-01',
    },
    defaultUpdatePatch: { status: 'ACTIVE' },
  },
  {
    id: 'R33-F18',
    name: 'Zero-Knowledge E2EE Sensitive Vault Mode',
    summary: 'Client-held key envelope encryption, zero-knowledge vault policies, and attested key rotation.',
    apiPath: '/api/v2/documenso/e2ee-vault',
    aliasPath: '/api/v2/documenso/r08-zero-knowledge-e2ee-sensitive-vault-mode',
    defaultCreatePayload: {
      vaultItemId: 'vault:legal',
      classification: 'CONFIDENTIAL',
      clientPublicKeyFingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      wrappedDekBase64: 'QUJDREVGR0hJSktMTU5PUA==',
      authorizedSubject: 'alex',
      zanzibarEdges: [{ subject: 'alex', relation: 'owner', object: 'vault:legal' }],
    },
    defaultUpdatePatch: { status: 'KEY_ROTATED' },
  },
  {
    id: 'R33-F19',
    name: 'Zero-Friction Importer & Interactive Templates',
    summary: 'Automated legacy envelope migration, PDF field auto-mapping, and interactive reusable templates.',
    apiPath: '/api/v2/documenso/onboarding-importer',
    aliasPath: '/api/v2/documenso/zero-friction-importer-interactive-templates',
    defaultCreatePayload: {
      sourceProvider: 'docusign',
      templateTitle: 'template-title-01',
      importedFields: [{ sourceFieldType: 'source-field-type-01', label: 'label-01', page: 1, required: true }],
    },
    defaultUpdatePatch: { status: 'MAPPING' },
  },
  {
    id: 'R33-F20',
    name: 'Stripe Usage Metering & Self-Serve Billing',
    summary: 'Stripe metered subscription entitlements, overage guardrails, and self-serve plan management.',
    apiPath: '/api/v2/documenso/billing-entitlements',
    aliasPath: '/api/v2/documenso/stripe-usage-metering-self-serve-billing',
    defaultCreatePayload: {
      planTier: 'FREE',
      billingPeriodIsoMonth: '2027-01',
      includedUnits: 1,
      stripeCustomerId: 'stripe-customer-id-01',
      usageEvents: [{ meterKey: 'envelopes_sent', units: 1 }],
    },
    defaultUpdatePatch: { status: 'OVERAGE_WARN' },
  },
];
