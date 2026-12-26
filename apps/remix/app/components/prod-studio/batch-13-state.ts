export type Batch13FeatureId = 'R33-F61' | 'R33-F62' | 'R33-F63' | 'R33-F64' | 'R33-F65';

export type Batch13FeatureMetadata = {
  readonly id: Batch13FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_13_FEATURES: readonly Batch13FeatureMetadata[] = [
  {
    id: 'R33-F61',
    name: 'Approved Clause Library & Assembly',
    summary:
      'Versioned legal clause catalog with approval gates, conditional assembly rules, and locked fallback language enforcement.',
    apiPath: '/api/v2/documenso/clause-library-assembly',
    aliasPath: '/api/v2/documenso/approved-clause-library-assembly',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      requiredCategories: ['CONFIDENTIALITY'],
      clauses: [
        {
          clauseId: 'clause-id-01',
          category: 'CONFIDENTIALITY',
          versionTag: 'version-tag-01',
          approvalStatus: 'APPROVED',
          bodyText: 'body-text-01',
        },
      ],
    },
    defaultUpdatePatch: { status: 'LOCKED_FOR_SIGNING' },
  },
  {
    id: 'R33-F62',
    name: 'Mobile-First Reflow Signing UX',
    summary:
      'Responsive document reflow engine for small screens with touch-friendly signature capture, zoom-free navigation, and offline resilience.',
    apiPath: '/api/v2/documenso/mobile-reflow-signing',
    aliasPath: '/api/v2/documenso/mobile-first-reflow-signing-ux',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      viewportWidthPx: 320,
      touchTargetSizePx: 48,
      sourcePdfSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      reflowBlockCount: 1,
    },
    defaultUpdatePatch: { status: 'SIGNED_MOBILE' },
  },
  {
    id: 'R33-F63',
    name: 'P7 HR Offer & Clinical Consent Packs',
    summary:
      'Pre-packaged multi-document HR offer letters and clinical consent bundles with sequential routing, retention policies, and HIPAA-aware logging.',
    apiPath: '/api/v2/documenso/hr-clinical-consent-packs',
    aliasPath: '/api/v2/documenso/p7-hr-offer-clinical-consent-packs',
    defaultCreatePayload: {
      packType: 'HR_OFFER_PACK',
      recipientEmail: 'signer@example.org',
      documentTemplateIds: ['document-template-ids-01'],
    },
    defaultUpdatePatch: { status: 'PARTIALLY_SIGNED' },
  },
  {
    id: 'R33-F64',
    name: 'Public PowerForms & Tablet Kiosk Mode',
    summary:
      'Self-service public signing links and shared tablet kiosk sessions with automatic reset, CAPTCHA abuse protection, and rate limits.',
    apiPath: '/api/v2/documenso/powerforms-kiosk-mode',
    aliasPath: '/api/v2/documenso/public-powerforms-tablet-kiosk-mode',
    defaultCreatePayload: { templateId: 'template-id-01', mode: 'PUBLIC_POWERFORM' },
    defaultUpdatePatch: { status: 'PAUSED' },
  },
  {
    id: 'R33-F65',
    name: 'Signer Proof & Attachment Collector',
    summary:
      'Required supporting document collection during signing with MIME/size validation, malware scan gating, and tamper-evident attachment hashes.',
    apiPath: '/api/v2/documenso/signer-proof-attachments',
    aliasPath: '/api/v2/documenso/signer-proof-attachment-collector',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      signerEmail: 'signer@example.org',
      attachmentType: 'GOV_ID_COPY',
      mimeType: 'application/pdf',
      sizeBytes: 1,
      contentSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      malwareScanStatus: 'CLEAN',
    },
    defaultUpdatePatch: { status: 'UNDER_REVIEW' },
  },
];
