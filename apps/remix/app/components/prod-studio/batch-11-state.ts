export type Batch11FeatureId = 'R33-F51' | 'R33-F52' | 'R33-F53' | 'R33-F54' | 'R33-F55';

export type Batch11FeatureMetadata = {
  readonly id: Batch11FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_11_FEATURES: readonly Batch11FeatureMetadata[] = [
  {
    id: 'R33-F51',
    name: 'R26 CRM Deal-to-Signature Automation',
    summary:
      'Automated CRM stage-triggered envelope creation, bi-directional deal field mapping, and signed-status writeback hooks.',
    apiPath: '/api/v2/documenso/crm-deal-signature',
    aliasPath: '/api/v2/documenso/r26-crm-deal-to-signature-automation',
    defaultCreatePayload: {
      dealId: 'deal-id-01',
      envelopeId: 'envelope-id-01',
      targetStage: 'PROPOSAL_SENT',
      requiredFieldKeys: ['deal'],
      fieldMapping: { deal: 'deal-01' },
    },
    defaultUpdatePatch: { status: 'CLOSED_WON_SYNCED' },
  },
  {
    id: 'R33-F52',
    name: 'R35 VDR Clickwrap NDA Unlock Gate',
    summary:
      'Virtual data room clickwrap NDA gating with signer verification, watermarked access grants, and automated expiration controls.',
    apiPath: '/api/v2/documenso/vdr-nda-unlock-gate',
    aliasPath: '/api/v2/documenso/r35-vdr-clickwrap-nda-unlock-gate',
    defaultCreatePayload: {
      dataRoomId: 'data-room-id-01',
      bidderEmail: 'signer@example.org',
      ndaEnvelopeId: 'nda-envelope-id-01',
      ndaPadesSealed: true,
    },
    defaultUpdatePatch: { status: 'ACCESS_REVOKED' },
  },
  {
    id: 'R33-F53',
    name: '21 CFR Part 11 GxP Validation Pack',
    summary:
      'FDA 21 CFR Part 11 compliant electronic signatures with re-authentication prompts, meaning-of-signature records, and IQ/OQ/PQ evidence.',
    apiPath: '/api/v2/documenso/part11-gxp-validation',
    aliasPath: '/api/v2/documenso/21-cfr-part-11-gxp-validation-pack',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      signerMeaning: 'AUTHORSHIP',
      dualFactorVerified: true,
      mfaFactor: 'PASSWORD_PLUS_TOTP',
      rfc3161TsaTokenHex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'GXP_PACK_EXPORTED' },
  },
  {
    id: 'R33-F54',
    name: 'Payment-Gated Signing (Stripe / UPI)',
    summary:
      'Pre-signature payment settlement gates supporting Stripe and UPI rails with idempotent webhook confirmation and automatic release.',
    apiPath: '/api/v2/documenso/payment-gated-signing',
    aliasPath: '/api/v2/documenso/payment-gated-signing-stripe-upi',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      rail: 'STRIPE_CARD',
      amountMinorUnits: 1,
      currency: 'USD',
      checkoutSessionToken: 'checkout-session-token-01',
      paymentStatus: 'PAID',
    },
    defaultUpdatePatch: { status: 'SEAL_HELD_PAYMENT_PENDING' },
  },
  {
    id: 'R33-F55',
    name: 'Multi-Party Hybrid Parallel / Seq DAG',
    summary:
      'Acyclic multi-party routing graphs combining sequential approval stages, parallel signing branches, and quorum join conditions.',
    apiPath: '/api/v2/documenso/hybrid-routing-dag',
    aliasPath: '/api/v2/documenso/multi-party-hybrid-parallel-seq-dag',
    defaultCreatePayload: { envelopeId: 'envelope-id-01', nodes: [{ nodeId: 'node-id-01', role: 'SIGNER' }] },
    defaultUpdatePatch: { status: 'ESCALATED' },
  },
];
