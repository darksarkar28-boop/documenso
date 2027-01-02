export type Batch3FeatureId = 'R33-F11' | 'R33-F12' | 'R33-F13' | 'R33-F14' | 'R33-F15';

export type Batch3FeatureMetadata = {
  readonly id: Batch3FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_3_FEATURES: readonly Batch3FeatureMetadata[] = [
  {
    id: 'R33-F11',
    name: 'Telemetry, Error & Usage Metering SLOs',
    summary: 'OpenTelemetry error budgets, latency SLO tracking, and billable tenant usage metering hooks.',
    apiPath: '/api/v2/documenso/telemetry-slo',
    aliasPath: '/api/v2/documenso/r07-telemetry-error-usage-metering-hook',
    defaultCreatePayload: {
      serviceName: 'service-name-01',
      windowMinutes: 1,
      traces: [{ traceId: 'trace-id-01', statusCode: 100, latencyMs: 1, costUsd: 1, baselineCostUsd: 1 }],
    },
    defaultUpdatePatch: { status: 'SLO_BREACH' },
  },
  {
    id: 'R33-F12',
    name: 'Typed MCP Server & Tool Schema Contract',
    summary: 'Model Context Protocol gateway exposing strictly typed signing tool schemas with runtime validation.',
    apiPath: '/api/v2/documenso/mcp-gateway',
    aliasPath: '/api/v2/documenso/typed-mcp-server-tool-schema-contract',
    defaultCreatePayload: { toolName: 'tool-name-01', riskLevel: 'READ_ONLY', capabilityScope: 'capability-scope-01' },
    defaultUpdatePatch: { status: 'APPROVED' },
  },
  {
    id: 'R33-F13',
    name: 'CloudEvents Durable Workflow Bridge',
    summary:
      'Events stay local unless queueDelivery is true and the destination matches an enabled subscription. Update a dead letter with a reason to replay it. Only the worker can confirm delivery.',
    apiPath: '/api/v2/documenso/cloudevents-bridge',
    aliasPath: '/api/v2/documenso/r03-cloudevents-durable-workflow-bridge',
    defaultCreatePayload: {
      workflowId: 'workflow-id-01',
      sourceEventType: 'source-event-type-01',
      targetWebhookUrl: 'https://example.org',
      queueDelivery: false,
      deliveryGuarantee: 'AT_LEAST_ONCE',
      partitionKey: 'partition-key-01',
      eventPayload: { amount: 100 },
    },
    defaultUpdatePatch: { status: 'ENQUEUED', note: 'Reviewed by operator' },
  },
  {
    id: 'R33-F14',
    name: 'Hybrid Lexical & Vector Search Adapter',
    summary: 'Reciprocal-rank fused BM25 lexical and dense vector search across tenant-scoped document clauses.',
    apiPath: '/api/v2/documenso/hybrid-search',
    aliasPath: '/api/v2/documenso/r24-hybrid-lexical-vector-search-adapter',
    defaultCreatePayload: {
      indexName: 'index-name-01',
      queryText: 'query-text-01',
      queryVector: [1, 1],
      documents: [{ docId: 'doc-id-01', title: 'title-01', text: 'text-01', embedding: [1, 1] }],
    },
    defaultUpdatePatch: { status: 'INDEXING' },
  },
  {
    id: 'R33-F15',
    name: 'Automated Contract, Load & Regression CI Suite',
    summary: 'Review contract changes, cross-tenant checks and measured response times. Only signed reports can pass.',
    apiPath: '/api/v2/documenso/ci-quality-suite',
    aliasPath: '/api/v2/documenso/automated-contract-load-regression-ci-suite',
    defaultCreatePayload: {
      suiteName: 'suite-name-01',
      commitSha: 'fae43c308ca174bc3437333a055d58856e66e5db',
      baselineContracts: [
        {
          path: 'path-01',
          method: 'GET',
          responseHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      ],
      candidateContracts: [
        {
          path: 'path-01',
          method: 'GET',
          responseHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      ],
      p95LatencyMs: 1,
    },
    defaultUpdatePatch: { status: 'DRIFT_DETECTED' },
  },
];
