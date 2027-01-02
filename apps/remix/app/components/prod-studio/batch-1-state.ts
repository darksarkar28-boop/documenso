export type Batch1FeatureId = 'R33-F01' | 'R33-F02' | 'R33-F03' | 'R33-F04' | 'R33-F05';

export type Batch1FeatureMetadata = {
  readonly id: Batch1FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_1_FEATURES: readonly Batch1FeatureMetadata[] = [
  {
    id: 'R33-F01',
    name: 'Multi-Provider eIDAS QES & Aadhaar eSign',
    summary: 'Qualified electronic signature orchestration across EU eIDAS QTSP and India Aadhaar eSign gateways.',
    apiPath: '/api/v2/documenso/qes-aadhaar',
    aliasPath: '/api/v2/documenso/multi-provider-eidas-qes-aadhaar-esign',
    defaultCreatePayload: {
      documentId: 'doc_qes_001',
      signerEmail: 'embedded-signer@acme.example',
      assuranceLevel: 'QES',
      providerProfile: 'hybrid_eu_in',
      documentSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      workflowSteps: [
        { id: 'step_eu_qes', provider: 'eidas_qes_csc', jurisdiction: 'EU', dependsOn: [] },
        { id: 'step_in_aadhaar', provider: 'aadhaar_esign_esp', jurisdiction: 'IN', dependsOn: ['step_eu_qes'] },
      ],
    },
    defaultUpdatePatch: { status: 'CHALLENGE_REQUESTED', checkpointNote: 'Request provider approval' },
  },
  {
    id: 'R33-F02',
    name: 'BYO-HSM & RFC 3161 Cryptographic Sealing',
    summary: 'Customer-managed HSM key binding and RFC 3161 trusted timestamp authority sealing.',
    apiPath: '/api/v2/documenso/byo-hsm',
    aliasPath: '/api/v2/documenso/byo-hsm-rfc-3161-cryptographic-sealing',
    defaultCreatePayload: {
      documentId: 'doc_hsm_001',
      hsmProvider: 'aws_cloudhsm',
      keyReference: 'arn:aws:cloudhsm:eu-central-1:123456789012:key/prod-seal-01',
      keyWrapAlgorithm: 'AES-256-GCM',
      digestAlgorithm: 'sha256',
      documentChunks: ['chunk-header-01', 'chunk-body-02'],
      tsaEndpoint: 'https://tsa.signet.internal/rfc3161',
    },
    defaultUpdatePatch: { status: 'VERIFIED', reason: 'RFC-3161 timestamp verified against customer HSM key' },
  },
  {
    id: 'R33-F03',
    name: 'OCR & AI Auto-Field Placement',
    summary: 'Automated signature, date, and form field detection powered by OCR and layout inference.',
    apiPath: '/api/v2/documenso/auto-fields',
    aliasPath: '/api/v2/documenso/r34-ocr-r38-ai-auto-field-placement',
    defaultCreatePayload: {
      documentId: 'doc_ocr_001',
      mode: 'HEURISTIC_OCR',
      minConfidence: 0.6,
      ocrTokens: [
        { text: 'Authorized Signature', page: 1, x: 0.12, y: 0.72, width: 0.28, height: 0.05, confidence: 0.96 },
        { text: 'Date Signed', page: 1, x: 0.55, y: 0.72, width: 0.18, height: 0.04, confidence: 0.94 },
      ],
    },
    defaultUpdatePatch: {
      status: 'REVIEWED',
      deltas: [
        {
          fieldId: 'fld_sig_manual_1',
          fieldType: 'SIGNATURE',
          recipientRole: 'SIGNER_1',
          page: 1,
          x: 0.14,
          y: 0.78,
          width: 0.25,
          height: 0.06,
          confidence: 1,
          lamportClock: 2,
          operation: 'UPSERT',
        },
      ],
    },
  },
  {
    id: 'R33-F04',
    name: 'Embedded White-Label Signing SDK',
    summary: 'Tenant-branded embedded signing session configurations with origin allowlists and theme tokens.',
    apiPath: '/api/v2/documenso/embedded-sdk',
    aliasPath: '/api/v2/documenso/embedded-white-label-signing-sdk',
    defaultCreatePayload: {
      documentId: 'doc_sdk_001',
      signerEmail: 'embedded-signer@acme.example',
      allowedOrigins: ['https://app.acme.example'],
      productionMode: true,
      scope: 'VIEW_AND_SIGN',
      expiresInSeconds: 3600,
      theme: {
        primaryColor: '#0F766E',
        accentColor: '#2563EB',
        backgroundColor: '#FFFFFF',
        textColor: '#0F172A',
        hidePoweredBy: true,
      },
    },
    defaultUpdatePatch: { status: 'ACTIVE', scope: 'SIGN_ONLY' },
  },
  {
    id: 'R33-F05',
    name: 'CRM Deal-to-Signature Auto-Sync',
    summary: 'Bi-directional CRM opportunity stage synchronization with signature envelopes and webhooks.',
    apiPath: '/api/v2/documenso/crm-sync',
    aliasPath: '/api/v2/documenso/r26-crm-deal-to-signature-auto-sync',
    defaultCreatePayload: {
      crmProvider: 'hubspot',
      dealId: 'deal_98765',
      dealStage: 'contract_sent',
      dealAmount: 48000,
      currency: 'USD',
      region: 'EU',
      accountTier: 'enterprise',
      templateId: 'tpl_msa_v2',
      rules: [
        {
          id: 'rule_stage',
          conditionField: 'dealStage',
          operator: 'eq',
          expectedValue: 'contract_sent',
          action: 'CREATE_ENVELOPE',
          dependsOn: [],
        },
        {
          id: 'rule_amount',
          conditionField: 'dealAmount',
          operator: 'gte',
          expectedValue: 25000,
          action: 'LOCK_DEAL_STAGE',
          dependsOn: ['rule_stage'],
        },
      ],
    },
    defaultUpdatePatch: { status: 'SYNCED', envelopeId: 'env_12345' },
  },
];
