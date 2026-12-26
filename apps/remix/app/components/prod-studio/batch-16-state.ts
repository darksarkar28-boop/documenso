export type Batch16FeatureId = 'R33-F76' | 'R33-F77' | 'R33-F78' | 'R33-F79' | 'R33-F80';

export type Batch16FeatureMetadata = {
  readonly id: Batch16FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_16_FEATURES: readonly Batch16FeatureMetadata[] = [
  {
    id: 'R33-F76',
    name: 'Tauri Desktop Signer Pro (PKCS#11 USB)',
    summary:
      'Native Tauri desktop signing client supporting PKCS#11 hardware USB tokens, smartcards, local digest verification, and offline signature export.',
    apiPath: '/api/v2/documenso/tauri-pkcs11-signer',
    aliasPath: '/api/v2/documenso/tauri-desktop-signer-pro-pkcs11-usb',
    defaultCreatePayload: {
      desktopClientVersion: '1.0.0',
      pkcs11SlotLabel: 'pkcs11-slot-label-01',
      hardwareTokenType: 'YUBIKEY_PIV',
      keyAlgorithm: 'RSA_3072',
      pinProtectedSession: true,
      certificateSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      documentDigestSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'SIGNING_COMPLETE' },
  },
  {
    id: 'R33-F77',
    name: 'Sovereign Air-Gapped Enterprise Helm',
    summary:
      'Self-contained Helm chart distribution for air-gapped enterprise Kubernetes clusters with offline image bundles, strict egress blocks, and local PKI.',
    apiPath: '/api/v2/documenso/sovereign-airgap-helm',
    aliasPath: '/api/v2/documenso/sovereign-air-gapped-enterprise-helm',
    defaultCreatePayload: {
      releaseName: 'release-name-01',
      chartVersion: '1.0.0',
      privateRegistryHost: 'registry.example.org',
      egressBlocked: true,
      imagesPinnedByDigest: true,
      sbomSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'DEPLOYING' },
  },
  {
    id: 'R33-F78',
    name: 'One-Click DocuSign / PandaDoc Migrator',
    summary:
      'Automated migration pipeline importing templates, envelopes, signer roles, and audit trails from DocuSign and PandaDoc with dry-run validation.',
    apiPath: '/api/v2/documenso/docusign-pandadoc-migrator',
    aliasPath: '/api/v2/documenso/one-click-docusign-pandadoc-migrator',
    defaultCreatePayload: {
      sourceProvider: 'DOCUSIGN',
      sourceAccountId: 'source-account-id-01',
      envelopeCount: 1,
      templateCount: 1,
      manifestSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'IMPORTING' },
  },
  {
    id: 'R33-F79',
    name: 'Open-Weight AI Model Research',
    summary:
      'Evaluation registry for self-hosted open-weight AI models covering clause extraction accuracy, latency benchmarks, privacy isolation, and quantization.',
    apiPath: '/api/v2/documenso/open-weight-ai-research',
    aliasPath: '/api/v2/documenso/open-weight-ai-model-research',
    defaultCreatePayload: {
      modelId: 'model-id-01',
      licenseSpdx: 'APACHE-2.0',
      weightsSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      parameterCountBillions: 1,
      contextWindowTokens: 2048,
      benchmarkAccuracyScore: 1,
      quantizationFormat: 'BF16',
    },
    defaultUpdatePatch: { status: 'APPROVED_FOR_SELF_HOST' },
  },
  {
    id: 'R33-F80',
    name: 'Autonomous Natural-Language AI Execution',
    summary:
      'Policy-gated natural-language workflow engine translating user intents into audited Documenso API plans with human-in-the-loop approval checkpoints.',
    apiPath: '/api/v2/documenso/autonomous-nl-ai-execution',
    aliasPath: '/api/v2/documenso/autonomous-natural-language-ai-execution',
    defaultCreatePayload: {
      instructionPrompt: 'Prepare the agreement for review',
      plannedAction: 'PREPARE_DRAFT',
      riskTier: 'LOW',
      targetEnvelopeIds: ['target-envelope-ids-01'],
    },
    defaultUpdatePatch: { status: 'AWAITING_HUMAN_CONFIRM' },
  },
];
