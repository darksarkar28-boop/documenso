export type Batch12FeatureId = 'R33-F56' | 'R33-F57' | 'R33-F58' | 'R33-F59' | 'R33-F60';

export type Batch12FeatureMetadata = {
  readonly id: Batch12FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_12_FEATURES: readonly Batch12FeatureMetadata[] = [
  {
    id: 'R33-F56',
    name: 'Bulk CSV / API Mass Envelope Engine',
    summary:
      'High-throughput CSV and API batch envelope dispatch with row-level schema validation, throttling controls, and partial-failure retry queues.',
    apiPath: '/api/v2/documenso/bulk-csv-envelope-engine',
    aliasPath: '/api/v2/documenso/bulk-csv-api-mass-envelope-engine',
    defaultCreatePayload: {
      templateId: 'template-id-01',
      batchLabel: 'batch-label-01',
      rows: [{ rowIndex: 1, recipientEmail: 'signer@example.org', recipientName: 'recipient-name-01' }],
    },
    defaultUpdatePatch: { status: 'DISPATCHING' },
  },
  {
    id: 'R33-F57',
    name: 'Biometric Passkey & Gov-ID Signer MFA',
    summary:
      'Step-up signer authentication combining WebAuthn biometric passkeys, government ID verification checks, and risk-tiered MFA policies.',
    apiPath: '/api/v2/documenso/signer-mfa-gov-id',
    aliasPath: '/api/v2/documenso/biometric-passkey-gov-id-signer-mfa',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      signerEmail: 'signer@example.org',
      method: 'WEBAUTHN_PASSKEY',
      assuranceLevel: 'IAL1_AAL1',
      challengeResponseVerified: true,
    },
    defaultUpdatePatch: { status: 'CHALLENGE_FAILED' },
  },
  {
    id: 'R33-F58',
    name: 'Remote Online Notarization (RON)',
    summary:
      'Commissioned notary session orchestration with KBA identity proofing, tamper-evident digital notary seals, and A/V journal archival.',
    apiPath: '/api/v2/documenso/remote-online-notarization',
    aliasPath: '/api/v2/documenso/remote-online-notarization-ron',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      notaryCommissionId: 'notary-commission-id-01',
      jurisdiction: 'jurisdiction-01',
      kbaPassed: true,
      avRecordingSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      journalEntrySequence: 1,
    },
    defaultUpdatePatch: { status: 'JOURNAL_ARCHIVED' },
  },
  {
    id: 'R33-F59',
    name: 'Zero-Knowledge R08 E2EE Envelope Vault',
    summary:
      'Client-side end-to-end encrypted envelope storage with zero-knowledge key wrapping, envelope rotation schedules, and verifiable integrity proofs.',
    apiPath: '/api/v2/documenso/e2ee-envelope-vault',
    aliasPath: '/api/v2/documenso/zero-knowledge-r08-e2ee-envelope-vault',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      clientKeyFingerprintHex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      plaintextBlobToSeal: 'plaintext-blob-to-seal-01',
    },
    defaultUpdatePatch: { status: 'KEY_ROTATED' },
  },
  {
    id: 'R33-F60',
    name: 'Post-Sign Obligation & Renewal Radar',
    summary:
      'Automated post-signature extraction and tracking of renewal windows, notice deadlines, SLAs, and multi-channel escalation alerts.',
    apiPath: '/api/v2/documenso/obligation-renewal-radar',
    aliasPath: '/api/v2/documenso/post-sign-obligation-renewal-radar',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      obligations: [
        {
          obligationId: 'obligation-id-01',
          kind: 'AUTO_RENEWAL',
          dueDateIso: '2028-01-10',
          noticeWindowDays: 1,
          ownerEmail: 'signer@example.org',
        },
      ],
    },
    defaultUpdatePatch: { status: 'RENEWAL_ALERTED' },
  },
];
