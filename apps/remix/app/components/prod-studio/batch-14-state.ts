export type Batch14FeatureId = 'R33-F66' | 'R33-F67' | 'R33-F68' | 'R33-F69' | 'R33-F70';

export type Batch14FeatureMetadata = {
  readonly id: Batch14FeatureId;
  readonly name: string;
  readonly summary: string;
  readonly apiPath: string;
  readonly aliasPath: string;
  readonly defaultCreatePayload: Readonly<Record<string, unknown>>;
  readonly defaultUpdatePatch: Readonly<Record<string, unknown>>;
};

export const BATCH_14_FEATURES: readonly Batch14FeatureMetadata[] = [
  {
    id: 'R33-F66',
    name: 'R22 ReBAC Org & Subsidiary Brand ACL',
    summary:
      'Relationship-based access control spanning parent orgs, subsidiaries, and brand workspaces with scoped inheritance and policy audits.',
    apiPath: '/api/v2/documenso/rebac-org-brand-acl',
    aliasPath: '/api/v2/documenso/r22-rebac-org-subsidiary-brand-acl',
    defaultCreatePayload: {
      orgId: 'org-id-01',
      brandId: 'brand-id-01',
      nodes: ['org-id-01', 'brand-id-01'],
      hierarchyEdges: [{ from: 'org-id-01', to: 'brand-id-01' }],
      relationTuple: 'ORG_ADMIN',
    },
    defaultUpdatePatch: { status: 'REVIEW_PENDING' },
  },
  {
    id: 'R33-F67',
    name: 'Tamper-Evident Public Verify Portal',
    summary:
      'Zero-auth public verification portal checking SHA-256 document digests, Merkle audit chains, and signing certificate validity.',
    apiPath: '/api/v2/documenso/public-verify-portal',
    aliasPath: '/api/v2/documenso/tamper-evident-public-verify-portal',
    defaultCreatePayload: {
      envelopeId: 'envelope-id-01',
      sealedPdfSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      submittedPdfSha256Hex: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      certificateSerialNumber: 'certificate-serial-number-01',
      publicLookupCode: 'public-lookup-code-01',
    },
    defaultUpdatePatch: { status: 'TAMPER_DETECTED' },
  },
  {
    id: 'R33-F68',
    name: 'MCP Server for Agentic Contracting',
    summary:
      'Model Context Protocol server exposing scoped contracting tools with human-in-the-loop approval gates, signed receipts, and audit trails.',
    apiPath: '/api/v2/documenso/mcp-agentic-contracting',
    aliasPath: '/api/v2/documenso/mcp-server-for-agentic-contracting',
    defaultCreatePayload: {
      agentClientId: 'agent-client-id-01',
      mcpToolName: 'list_templates',
      targetEnvelopeId: 'target-envelope-id-01',
    },
    defaultUpdatePatch: { status: 'AWAITING_HUMAN_APPROVAL' },
  },
  {
    id: 'R33-F69',
    name: 'R07 Signing Funnel & Friction BI',
    summary:
      'Privacy-safe funnel analytics measuring open-to-sign conversion, field drop-off hotspots, device latency, and completion cohorts.',
    apiPath: '/api/v2/documenso/signing-funnel-friction-bi',
    aliasPath: '/api/v2/documenso/r07-signing-funnel-friction-bi',
    defaultCreatePayload: {
      cohortLabel: 'cohort-label-01',
      sentCount: 1,
      openedCount: 1,
      fieldInteractedCount: 1,
      completedCount: 1,
      medianTimeToSignSeconds: 1,
    },
    defaultUpdatePatch: { status: 'FRICTION_ALERT' },
  },
  {
    id: 'R33-F70',
    name: 'R25 Branded Mailer & Smart Reminders',
    summary:
      'White-label transactional email templates with DKIM alignment, timezone-aware reminder cadences, and automatic stop-on-sign rules.',
    apiPath: '/api/v2/documenso/branded-mailer-reminders',
    aliasPath: '/api/v2/documenso/r25-branded-mailer-smart-reminders',
    defaultCreatePayload: {
      brandName: 'brand-name-01',
      senderDomain: 'example.org',
      dkimVerified: true,
      spfVerified: true,
    },
    defaultUpdatePatch: { status: 'PAUSED' },
  },
];
