export type Batch10FeatureId = 'R33-F46' | 'R33-F47' | 'R33-F48' | 'R33-F49' | 'R33-F50';

export type Batch10FeatureMetadata = {
  readonly id: Batch10FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_10_FEATURES: readonly Batch10FeatureMetadata[] = [
  {
    id: 'R33-F46',
    name: 'R11 Pre-Sign CRDT Clause Redlining',
    summary:
      'Conflict-free collaborative clause redlining with revision snapshots, attribution logs, and pre-sign freeze locks.',
    apiPath: '/api/v2/documenso/crdt-redlining',
    aliasPath: '/api/v2/documenso/r11-pre-sign-crdt-clause-redlining',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      operations: [{ clauseId: 'clause-id-01', opType: 'INSERT', astSchemaVersion: 'r11-ast-v2', syncLatencyMs: 1 }],
    },
    defaultUpdatePatch: { status: 'LOCKED_FOR_R01_PDF' },
  },
  {
    id: 'R33-F47',
    name: 'AI Contract Playbook & Risk Copilot',
    summary:
      'Automated contract playbook matching, deviation scoring, fallback clause suggestions, and reviewer escalation gates.',
    apiPath: '/api/v2/documenso/playbook-risk-copilot',
    aliasPath: '/api/v2/documenso/ai-contract-playbook-risk-copilot',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      playbookId: 'playbook-id-01',
      findings: [
        { clauseId: 'clause-id-01', riskCategory: 'INDEMNITY', severity: 'LOW', page: 1, bbox: [10, 12, 42, 48] },
      ],
    },
    defaultUpdatePatch: { status: 'LEGAL_REVIEW_REQUIRED' },
  },
  {
    id: 'R33-F48',
    name: 'R34 OCR Scanned Field Auto-Placement',
    summary:
      'OCR-assisted anchor detection and confidence-scored auto-placement for signature, date, and text fields on scanned PDFs.',
    apiPath: '/api/v2/documenso/ocr-field-auto-placement',
    aliasPath: '/api/v2/documenso/r34-ocr-scanned-field-auto-placement',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      detectedFields: [{ fieldType: 'SIGNATURE', page: 1, iouScore: 1, confidence: 1 }],
    },
    defaultUpdatePatch: { status: 'CONFIDENCE_REVIEW_REQUIRED' },
  },
  {
    id: 'R33-F49',
    name: 'Completed-Only Embedded Signing SDK',
    summary:
      'Hardened embedded signing SDK sessions with origin allowlists, signed tokens, and completed-only document download guards.',
    apiPath: '/api/v2/documenso/embedded-signing-sdk',
    aliasPath: '/api/v2/documenso/completed-only-embedded-signing-sdk',
    defaultCreatePayload: { envelopeId: 'envelope-id-01', allowedOrigin: 'https://example.org' },
    defaultUpdatePatch: { status: 'COMPLETED_BILLED' },
  },
  {
    id: 'R33-F50',
    name: 'Conditional Logic & Calculated CLM',
    summary:
      'Dynamic field visibility rules, deterministic calculated formulas, and CLM workflow triggers across envelope lifecycles.',
    apiPath: '/api/v2/documenso/conditional-logic-clm',
    aliasPath: '/api/v2/documenso/conditional-logic-calculated-clm',
    defaultCreatePayload: { envelopeId: 'envelope-id-01', rules: [{ fieldId: 'field-id-01', operation: 'CONSTANT' }] },
    defaultUpdatePatch: { status: 'RERENDER_REQUESTED' },
  },
];
