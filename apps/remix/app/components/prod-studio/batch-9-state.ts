export type Batch9FeatureId = 'R33-F41' | 'R33-F42' | 'R33-F43' | 'R33-F44' | 'R33-F45';

export type Batch9FeatureMetadata = {
  readonly id: Batch9FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_9_FEATURES: readonly Batch9FeatureMetadata[] = [
  {
    id: 'R33-F41',
    name: 'R01 Sign-Ready AcroForm Bridge',
    summary:
      'Bidirectional AcroForm field extraction, widget coordinate normalization, and sign-ready PDF preparation bridges.',
    apiPath: '/api/v2/documenso/acroform-bridge',
    aliasPath: '/api/v2/documenso/r01-sign-ready-acroform-bridge',
    defaultCreatePayload: {
      templateId: 'template-id-01',
      sourceFormat: 'HTML',
      pageCount: 1,
      anchors: [{ fieldName: 'field-name-01', page: 1, xPt: 1, yPt: 1, driftPt: 0.2 }],
    },
    defaultUpdatePatch: { status: 'OCR_FALLBACK' },
  },
  {
    id: 'R33-F42',
    name: 'PAdES-B-LTV & RFC 3161 Archival',
    summary:
      'Long-term validation PDF signatures with embedded OCSP/CRL revocation chains and RFC 3161 trusted timestamping.',
    apiPath: '/api/v2/documenso/pades-ltv-archival',
    aliasPath: '/api/v2/documenso/pades-b-ltv-rfc-3161-archival',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      documentSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      tsaEndpoints: [{ url: 'https://example.org', healthy: true }],
    },
    defaultUpdatePatch: { status: 'RESEALED_LTA' },
  },
  {
    id: 'R33-F43',
    name: 'Multi-Provider eIDAS QES CSC v2',
    summary:
      'Cloud Signature Consortium v2 orchestration across qualified trust service providers for EU eIDAS QES signing.',
    apiPath: '/api/v2/documenso/eidas-qes-csc-v2',
    aliasPath: '/api/v2/documenso/multi-provider-eidas-qes-csc-v2',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      credentialId: 'credential-id-01',
      documentSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      qtspPriorityList: [{ provider: 'SWISSCOM', healthy: true }],
    },
    defaultUpdatePatch: { status: 'QES_SIGNED' },
  },
  {
    id: 'R33-F44',
    name: 'India Aadhaar eSign & DSC Token Hub',
    summary:
      'CCA-compliant Aadhaar eSign ESP gateway bindings and USB/PKCS#11 Class-3 DSC hardware token signing workflows.',
    apiPath: '/api/v2/documenso/aadhaar-dsc-hub',
    aliasPath: '/api/v2/documenso/india-aadhaar-esign-dsc-token-hub',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      authChannel: 'AADHAAR_OTP',
      aspCode: 'asp-code-01',
      signerVidLast4: '1234',
      documentSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'ASYNC_POLL_PENDING' },
  },
  {
    id: 'R33-F45',
    name: 'BYO-HSM & CloudKMS Zero-Exfil Sign',
    summary:
      'Customer-managed HSM and CloudKMS digest signing connectors guaranteeing private keys never leave customer boundaries.',
    apiPath: '/api/v2/documenso/byo-hsm-zero-exfil',
    aliasPath: '/api/v2/documenso/byo-hsm-cloudkms-zero-exfil-sign',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      hsmBackend: 'PKCS11_ON_PREM',
      keyReferenceUri: 'pkcs11:object=signing',
      localDigestSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    defaultUpdatePatch: { status: 'HSM_ATTESTED' },
  },
];
