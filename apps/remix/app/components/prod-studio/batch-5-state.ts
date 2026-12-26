export type Batch5FeatureId = 'R33-F21' | 'R33-F22' | 'R33-F23' | 'R33-F24' | 'R33-F25';

export type Batch5FeatureMetadata = {
  readonly id: Batch5FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_5_FEATURES: readonly Batch5FeatureMetadata[] = [
  {
    id: 'R33-F21',
    name: 'Edge Caching & Streaming Latency Optimization',
    summary: 'Regional CDN edge cache policies, streaming SSR hydration budgets, and stale-while-revalidate rules.',
    apiPath: '/api/v2/documenso/edge-caching',
    aliasPath: '/api/v2/documenso/edge-caching-streaming-latency-optimization',
    defaultCreatePayload: {
      routePattern: 'route-pattern-01',
      cacheTier: 'EDGE_CDN',
      baselineP95Ms: 1,
      observedP95Ms: 1,
    },
    defaultUpdatePatch: { status: 'SLA_MISSED' },
  },
  {
    id: 'R33-F22',
    name: 'CRDT Multiplayer Co-Editing & Presence',
    summary: 'Conflict-free replicated document sessions, live cursor presence channels, and state vector snapshots.',
    apiPath: '/api/v2/documenso/crdt-collab',
    aliasPath: '/api/v2/documenso/r11-crdt-multiplayer-co-editing-presence',
    defaultCreatePayload: {
      documentId: 'document-id-01',
      localStateVector: { amount: 100 },
      incomingStateVector: { amount: 100 },
      deltaUpdateBase64: 'AQIDBA==',
      activePeers: [{ peerId: 'peer-id-01', displayName: 'display-name-01', cursorPage: 1 }],
    },
    defaultUpdatePatch: { status: 'COMPACTING' },
  },
  {
    id: 'R33-F23',
    name: 'Embedded Analytics & Executive Dashboards',
    summary: 'Tenant-scoped KPI widgets, signed embed tokens, and scheduled executive completion-rate digests.',
    apiPath: '/api/v2/documenso/embedded-analytics',
    aliasPath: '/api/v2/documenso/r37-embedded-analytics-executive-dashboards',
    defaultCreatePayload: { dashboardId: 'dashboard-id-01', allowedMetrics: ['allowed-metrics-01'] },
    defaultUpdatePatch: { status: 'PAUSED' },
  },
  {
    id: 'R33-F24',
    name: 'Deterministic PDF & Branded Report Export',
    summary: 'Reproducible PDF rendering profiles, brand theme manifests, and SHA-256 export artifact checksums.',
    apiPath: '/api/v2/documenso/pdf-export',
    aliasPath: '/api/v2/documenso/r01-deterministic-pdf-branded-report-export',
    defaultCreatePayload: {
      templateId: 'template-id-01',
      pdfConformance: 'PDF_A_1B',
      brandTitle: 'brand-title-01',
      sections: [{ heading: 'heading-01', body: 'body-01' }],
    },
    defaultUpdatePatch: { status: 'RENDERED' },
  },
  {
    id: 'R33-F25',
    name: 'Feature Flags & Controlled Rollout SDK',
    summary: 'Percentage-based progressive rollouts, deterministic cohort bucketing, and emergency kill switches.',
    apiPath: '/api/v2/documenso/feature-flags',
    aliasPath: '/api/v2/documenso/r16-feature-flags-controlled-rollout-sdk',
    defaultCreatePayload: { flagKey: 'signing_v2', subjectId: 'subject-id-01', rolloutPct: 1 },
    defaultUpdatePatch: { status: 'PAUSED' },
  },
];
