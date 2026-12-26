export type Batch6FeatureId = 'R33-F26' | 'R33-F27' | 'R33-F28' | 'R33-F29' | 'R33-F30';

export type Batch6FeatureMetadata = {
  readonly id: Batch6FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload:
    | Readonly<Record<string, unknown>>
    | ((tenantId: string) => Readonly<Record<string, unknown>>);
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_6_FEATURES: readonly Batch6FeatureMetadata[] = [
  {
    id: 'R33-F26',
    name: 'Branded Email Edge & Inbound Reply Pipe',
    summary: 'Custom-domain DKIM/SPF outbound routing, signed inbound reply webhooks, and thread correlation rules.',
    apiPath: '/api/v2/documenso/email-edge',
    aliasPath: '/api/v2/documenso/r25-branded-email-edge-inbound-reply-pipe',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      senderDomain: 'example.org',
      recipientEmail: 'signer@example.org',
      subject: 'subject-01',
    },
    defaultUpdatePatch: { status: 'DISPATCHED' },
  },
  {
    id: 'R33-F27',
    name: 'Enterprise SSO (SAML/OIDC), SCIM & Immutable Audit Log',
    summary:
      'IdP federation profiles, SCIM v2 directory provisioning cursors, and hash-chained immutable audit exports.',
    apiPath: '/api/v2/documenso/sso-scim',
    aliasPath: '/api/v2/documenso/sso-saml-oidc-scim-immutable-audit-log',
    defaultCreatePayload: (tenantId) => ({
      idpProtocol: 'SAML_2_0',
      idpIssuerUrl: 'https://example.org',
      scimSyncBatchId: 'scim-sync-batch-id-01',
      groupMappings: [
        {
          scimGroupId: 'scim-group-id-01',
          displayName: 'display-name-01',
          targetRebacRelation: 'owner',
          memberSubjects: [`${tenantId}:alex`],
        },
      ],
    }),
    defaultUpdatePatch: { status: 'DEPROVISIONING' },
  },
  {
    id: 'R33-F28',
    name: 'LightRAG Multi-Hop Context Enrichment',
    summary: 'Knowledge-graph entity indexing, multi-hop retrieval budgets, and grounded clause citation synthesis.',
    apiPath: '/api/v2/documenso/lightrag-graph',
    aliasPath: '/api/v2/documenso/r42-lightrag-multi-hop-context-enrichment',
    defaultCreatePayload: {
      seedEntity: 'from-entity-01',
      edges: [{ fromEntity: 'from-entity-01', relation: 'relation-01', toEntity: 'to-entity-01' }],
    },
    defaultUpdatePatch: { status: 'REBUILDING' },
  },
  {
    id: 'R33-F29',
    name: 'Multilingual TTS & Voice Command Mode',
    summary:
      'Locale-aware neural speech synthesis profiles, accessible signing narration, and confirmed voice intents.',
    apiPath: '/api/v2/documenso/voice-tts',
    aliasPath: '/api/v2/documenso/r02-multilingual-tts-r10-voice-command-mode',
    defaultCreatePayload: { codec: 'OPUS_24K', mode: 'TTS_READOUT', transcriptText: 'transcript-text-01' },
    defaultUpdatePatch: { status: 'COMPLETED' },
  },
  {
    id: 'R33-F30',
    name: 'Neural OCR & Attachment Ingestion',
    summary: 'Layout-aware OCR extraction pipelines, attachment malware scanning, and structured field normalization.',
    apiPath: '/api/v2/documenso/neural-ocr',
    aliasPath: '/api/v2/documenso/r34-neural-ocr-r43-attachment-ingestion',
    defaultCreatePayload: {
      attachmentId: 'attachment-id-01',
      pageCount: 1,
      meanConfidence: 1,
      extractedWords: [{ text: 'text-01', page: 1, bbox: [10, 10, 60, 22], confidence: 1 }],
    },
    defaultUpdatePatch: { status: 'ESCALATED_VLM' },
  },
];
