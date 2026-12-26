export type Batch7FeatureId = 'R33-F31' | 'R33-F32' | 'R33-F33' | 'R33-F34' | 'R33-F35';

export type Batch7FeatureMetadata = {
  readonly id: Batch7FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_7_FEATURES: readonly Batch7FeatureMetadata[] = [
  {
    id: 'R33-F31',
    name: 'Air-Gapped Sovereign Docker & Helm Bundle',
    summary:
      'Signed offline container bundles, Helm chart provenance manifests, and zero-egress air-gap verification policies.',
    apiPath: '/api/v2/documenso/sovereign-bundle',
    aliasPath: '/api/v2/documenso/air-gapped-sovereign-docker-helm-bundle',
    defaultCreatePayload: {
      releaseVersion: '1.0.0',
      helmChartVersion: '1.0.0',
      containerImages: [
        { name: 'documenso', digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      ],
    },
    defaultUpdatePatch: { status: 'RECONCILING' },
  },
  {
    id: 'R33-F32',
    name: 'Sandboxed Plugin Marketplace & Hook Runtime',
    summary:
      'Isolated WebAssembly/worker plugin sandboxes, signed lifecycle hook manifests, and scoped capability permissions.',
    apiPath: '/api/v2/documenso/plugin-runtime',
    aliasPath: '/api/v2/documenso/sandboxed-plugin-marketplace-hook-runtime',
    defaultCreatePayload: {
      pluginSlug: 'audit-trail',
      pluginVersion: 'plugin-version-01',
      hookEvent: 'envelope.pre_send',
      requestedCapabilities: ['requested-capabilities-01'],
    },
    defaultUpdatePatch: { status: 'ENABLED' },
  },
  {
    id: 'R33-F33',
    name: 'Full i18n, RTL & Regional Compliance Pack',
    summary:
      'Locale message catalogs, bidirectional RTL layout profiles, and jurisdiction-specific e-signature compliance packs.',
    apiPath: '/api/v2/documenso/i18n-compliance',
    aliasPath: '/api/v2/documenso/full-i18n-rtl-regional-compliance-pack',
    defaultCreatePayload: { locale: 'en-GB', complianceRegion: 'EU_GDPR', messages: { sign: 'Sign document' } },
    defaultUpdatePatch: { status: 'PUBLISHED' },
  },
  {
    id: 'R33-F34',
    name: 'Offline-First Responsive PWA & Push Alerts',
    summary:
      'Service-worker cache manifests, conflict-safe offline signing queues, and VAPID-signed web push alert policies.',
    apiPath: '/api/v2/documenso/offline-pwa',
    aliasPath: '/api/v2/documenso/offline-first-responsive-pwa-push-alerts',
    defaultCreatePayload: {
      deviceId: 'device-id-01',
      lastSyncedSeq: 0,
      queuedMutations: [{ mutationId: 'mutation-id-01', seq: 1, op: 'SIGN_FIELD' }],
    },
    defaultUpdatePatch: { status: 'CONFLICT_QUEUED' },
  },
  {
    id: 'R33-F35',
    name: 'Self-Optimizing Autonomous Domain Agent v2',
    summary:
      'Goal-bounded autonomous workflow policies, confidence-gated human approvals, and continuous evaluation telemetry.',
    apiPath: '/api/v2/documenso/autonomous-agent-v2',
    aliasPath: '/api/v2/documenso/self-optimizing-autonomous-domain-agent-v2',
    defaultCreatePayload: { objective: 'objective-01', planSteps: [{ id: 'id-01', action: 'action-01' }] },
    defaultUpdatePatch: { status: 'EXECUTING' },
  },
];
