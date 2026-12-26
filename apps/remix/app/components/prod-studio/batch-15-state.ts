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
      shardClusterId: 'shard-cluster-id-01',
      primaryRegion: 'EU_FRANKFURT',
      backupRegion: 'EU_FRANKFURT',
      kmsKeyArn: 'kms-key-arn-01',
    },
    defaultUpdatePatch: { status: 'REBALANCING' },
  },
  {
    id: 'R33-F72',
    name: 'Digital Seals, Hanko & Witness Blocks',
    summary:
      'Cryptographic corporate seals, traditional Hanko stamp overlays, and sequential witness attestation blocks with tamper-evident audit seals.',
    apiPath: '/api/v2/documenso/digital-seals-hanko-witness',
    aliasPath: '/api/v2/documenso/digital-seals-hanko-witness-blocks',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      blockType: 'CORPORATE_ESEAL',
      signerEmail: 'signer@example.org',
      legalEntityName: 'legal-entity-name-01',
      sealImageSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'WITNESS_VERIFIED' },
  },
  {
    id: 'R33-F73',
    name: 'R03 Event-Driven CLM Workflow Bus',
    summary:
      'Idempotent event bus dispatching contract lifecycle transitions to downstream CRM, ERP, and webhook subscribers with dead-letter recovery.',
    apiPath: '/api/v2/documenso/clm-workflow-bus',
    aliasPath: '/api/v2/documenso/r03-event-driven-clm-workflow-bus',
    defaultCreatePayload: {
      workflowName: 'workflow-name-01',
      triggerEventType: 'trigger-event-type-01',
      sinkWebhookUrl: 'https://example.org',
      nodes: ['send', 'notify'],
      edges: [{ from: 'send', to: 'notify' }],
    },
    defaultUpdatePatch: { status: 'PAUSED' },
  },
  {
    id: 'R33-F74',
    name: 'WCAG 2.2 AA Accessible Signing Flow',
    summary:
      'Accessible signing experience enforcing keyboard-only traversal, ARIA live announcements, high-contrast focus rings, and screen-reader field labels.',
    apiPath: '/api/v2/documenso/wcag-accessible-signing',
    aliasPath: '/api/v2/documenso/wcag-2-2-aa-accessible-signing-flow',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      normalTextContrastRatio: 7,
      largeTextContrastRatio: 5,
      keyboardNavigable: true,
      screenReaderLabelsComplete: true,
    },
    defaultUpdatePatch: { status: 'REMEDIATION_NEEDED' },
  },
  {
    id: 'R33-F75',
    name: 'Multi-Language Signer UX (45 Locales)',
    summary:
      'Localized signing interface covering 45 locales with RTL layout mirroring, ICU date/number formatting, and locale-locked legal consent prompts.',
    apiPath: '/api/v2/documenso/multilanguage-signer-ux',
    aliasPath: '/api/v2/documenso/multi-language-signer-ux-45-locales',
    defaultCreatePayload: { envelopeId: 'envelope-id-01', signerLocale: 'en-US' },
    defaultUpdatePatch: { status: 'LOCALE_SWITCHED' },
  },
];
