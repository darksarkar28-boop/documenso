export type Batch8FeatureId = 'R33-F36' | 'R33-F37' | 'R33-F38' | 'R33-F39' | 'R33-F40';

export type Batch8FeatureMetadata = {
  readonly id: Batch8FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_8_FEATURES: readonly Batch8FeatureMetadata[] = [
  {
    id: 'R33-F36',
    name: 'Active-Active Multi-Region Geo-Replication',
    summary:
      'Multi-region active-active replication topologies, conflict-resolution quorums, and automated regional failover policies.',
    apiPath: '/api/v2/documenso/multi-region',
    aliasPath: '/api/v2/documenso/active-active-multi-region-geo-replication',
    defaultCreatePayload: {
      homeRegion: 'us-east-1',
      replicaRegions: ['eu-central-1'],
      routingMode: 'GEO_DNS_LOWEST_RTT',
    },
    defaultUpdatePatch: { status: 'REPLICATING' },
  },
  {
    id: 'R33-F37',
    name: 'Cross-Org Federated Sharing & Data Marketplace',
    summary:
      'Scoped cross-organization federation agreements, signed data-sharing contracts, and marketplace catalog governance.',
    apiPath: '/api/v2/documenso/federated-sharing',
    aliasPath: '/api/v2/documenso/cross-org-federated-sharing-data-marketplace',
    defaultCreatePayload: {
      partnerOrgId: 'partner-org-id-01',
      offeredCapabilities: ['read'],
      requestedCapabilities: ['read'],
      encryptionMode: 'E2EE_R08',
    },
    defaultUpdatePatch: { status: 'ACTIVE' },
  },
  {
    id: 'R33-F38',
    name: 'Web App Session Bootstrap',
    summary:
      'Signed session bootstrap manifests, tenant context hydration settings, and feature-flag initialization envelopes.',
    apiPath: '/api/v2/documenso/web-app',
    aliasPath: '/api/v2/documenso/session-bootstrap',
    defaultCreatePayload: { workspaceSlug: 'legal' },
    defaultUpdatePatch: { status: 'ONBOARDING' },
  },
  {
    id: 'R33-F39',
    name: 'Standalone Desktop App & Smartcard Signer',
    summary:
      'Cross-platform desktop signing clients, PKCS#11 hardware smartcard bridge configs, and code-signed auto-update channels.',
    apiPath: '/api/v2/documenso/desktop-app',
    aliasPath: '/api/v2/documenso/standalone-desktop-app-documenso-smartcard-signe',
    defaultCreatePayload: {
      deviceId: 'device-id-01',
      platformOs: 'WIN_11',
      lastSeq: 0,
      pendingOps: [{ opId: 'op-id-01', seq: 1, kind: 'PKCS11_SIGN' }],
    },
    defaultUpdatePatch: { status: 'OFFLINE_QUEUED' },
  },
  {
    id: 'R33-F40',
    name: 'Final Platform Integration & Signet Document Cloud',
    summary:
      'Unified end-to-end platform integration manifests binding Documenso workflows to the P2 Signet Document Cloud plane.',
    apiPath: '/api/v2/documenso/platform-integration',
    aliasPath: '/api/v2/documenso/final-platform-integration-p2-signet-document-cloud',
    defaultCreatePayload: {
      platformId: 'P2_SIGNET_DOCUMENT_CLOUD',
      participatingRepos: ['R01'],
      zedToken: 'zed-token-01',
    },
    defaultUpdatePatch: { status: 'STANDALONE_FALLBACK' },
  },
];
