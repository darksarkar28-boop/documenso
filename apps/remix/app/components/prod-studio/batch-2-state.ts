export type Batch2FeatureId = 'R33-F06' | 'R33-F07' | 'R33-F08' | 'R33-F09' | 'R33-F10';

export type Batch2FeatureMetadata = {
  readonly id: Batch2FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_2_FEATURES: readonly Batch2FeatureMetadata[] = [
  {
    id: 'R33-F06',
    name: 'Dynamic Conditional & Calculated Fields',
    summary: 'Deterministic visibility rules and sandboxed formula evaluation across multi-signer envelope fields.',
    apiPath: '/api/v2/documenso/dynamic-fields',
    aliasPath: '/api/v2/documenso/dynamic-conditional-calculated-fields',
    defaultCreatePayload: {
      templateId: 'template-id-01',
      documentId: 'document-id-01',
      fieldValues: { amount: 100 },
      calculatedFields: [{ key: 'key-01', operation: 'SUM', operands: ['amount'] }],
    },
    defaultUpdatePatch: { status: 'EVALUATED' },
  },
  {
    id: 'R33-F07',
    name: '21 CFR Part 11 & PAdES-LTV Archival',
    summary: 'FDA 21 CFR Part 11 signing manifestation with PAdES-LTV DSS validation and immutable archival sealing.',
    apiPath: '/api/v2/documenso/cfr21-pades-ltv',
    aliasPath: '/api/v2/documenso/21-cfr-part-11-pades-ltv-archival',
    defaultCreatePayload: {
      documentId: 'document-id-01',
      envelopeId: 'envelope-id-01',
      retentionYears: 1,
      documentSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      archivalStandard: 'PADES_B_LTV',
      signerMeaning: 'AUTHORSHIP',
      downstreamTargets: [{ targetId: 'target-id-01', endpointUrl: 'https://example.org' }],
    },
    defaultUpdatePatch: { status: 'LTV_VERIFIED' },
  },
  {
    id: 'R33-F08',
    name: 'Payment-Gated Bulk Send Envelopes',
    summary: 'Batch envelope dispatch gated on verified payment intent capture with per-recipient settlement tracking.',
    apiPath: '/api/v2/documenso/payment-bulk-send',
    aliasPath: '/api/v2/documenso/payment-gated-bulk-send-envelopes',
    defaultCreatePayload: {
      templateId: 'template-id-01',
      campaignName: 'campaign-name-01',
      paymentGate: { required: true, provider: 'stripe', amountCents: 1, currency: 'USD' },
      isolateQuota: { maxCpuMs: 10, maxMemoryMb: 16, chunkSize: 1 },
      recipients: [{ email: 'signer@example.org', name: 'name-01' }],
    },
    defaultUpdatePatch: { status: 'CANCELLED' },
  },
  {
    id: 'R33-F09',
    name: 'AuthZed ReBAC Tenant Isolation',
    summary:
      'Stored policies are previews. Use the permission check for an active policy and the current administrator. A missing provider or unverified condition denies access.',
    apiPath: '/api/v2/documenso/rebac-isolation',
    aliasPath: '/api/v2/documenso/r22-authzed-rebac-tenant-isolation',
    defaultCreatePayload: {
      namespace: 'organisation',
      objectId: 'object-id-01',
      relation: 'owner',
      subjectType: 'user',
      subjectId: 'subject-id-01',
      effect: 'ALLOW',
    },
    defaultUpdatePatch: { status: 'ACTIVE', reason: 'Policy reviewed' },
  },
  {
    id: 'R33-F10',
    name: 'Unified AI Router & DLP Guardrails',
    summary: 'Policy-driven multi-model AI routing with pre-flight PII/PHI redaction and egress DLP enforcement.',
    apiPath: '/api/v2/documenso/ai-router-dlp',
    aliasPath: '/api/v2/documenso/r38-unified-ai-router-dlp-guardrails',
    defaultCreatePayload: {
      taskType: 'clause_extraction',
      promptText: 'prompt-text-01',
      candidates: [
        { provider: 'openai', modelId: 'model-id-01', costPer1kTokensUsd: 1, expectedLatencyMs: 1, qualityScore: 1 },
      ],
    },
    defaultUpdatePatch: { status: 'DLP_REDACTED' },
  },
];
