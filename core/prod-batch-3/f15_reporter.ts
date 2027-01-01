import { z } from 'zod';
import { computePayloadHash } from '../prod-batch-1/shared_primitives';
import { type F15CreateInput, f15CreateSchema, verifiedEvidence } from './f15_ci_quality_suite';

const receipt = z.object({
  record: z.object({
    tenant_id: z.string(),
    request_hash: z.string(),
    status: z.enum(['PASSED', 'DRIFT_DETECTED', 'IDOR_VIOLATION', 'SLA_BREACH']),
    payload_json: z.object({ commitSha: z.string(), suiteName: z.string(), provenanceVerified: z.literal(true) }),
  }),
});

export interface QualityReporter {
  publish(report: F15CreateInput): Promise<z.infer<typeof receipt>['record']['status']>;
}

export function qualityReporter(env: Record<string, string | undefined>): QualityReporter {
  const tenant = env.DOCUMENSO_CI_REPORT_TENANT;
  const token = env.DOCUMENSO_CI_REPORT_TOKEN;
  const origin = new URL(env.DOCUMENSO_CI_REPORT_ORIGIN ?? '');
  const publicKey = env.DOCUMENSO_CI_VERIFICATION_KEY;
  if (
    !tenant ||
    !publicKey ||
    !token ||
    token.length < 32 ||
    token === env.DOCUMENSO_PROD_SIGNING_SECRET ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.hash ||
    origin.search ||
    !(origin.protocol === 'https:' || (origin.protocol === 'http:' && origin.hostname === '127.0.0.1'))
  ) {
    throw new Error('Invalid quality reporter configuration');
  }
  const url = new URL('/api/v2/documenso/ci-quality-suite', origin);
  return {
    async publish(raw) {
      const report = f15CreateSchema.strict().parse(raw);
      if (!verifiedEvidence(tenant, report, publicKey)) {
        throw new Error('Unsigned or mismatched quality report');
      }
      const fingerprint = computePayloadHash(report);
      const result = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          authorization: `Bearer ${token}`,
          'x-tenant-id': tenant,
          'content-type': 'application/json',
          'idempotency-key': fingerprint,
        },
        body: JSON.stringify(report),
      });
      if (![200, 201].includes(result.status)) {
        await result.body?.cancel();
        throw new Error(`Quality reporting failed (${result.status})`);
      }
      const { record } = receipt.parse(await result.json());
      if (
        record.tenant_id !== tenant ||
        record.request_hash !== fingerprint ||
        record.payload_json.commitSha !== report.commitSha ||
        record.payload_json.suiteName !== report.suiteName
      ) {
        throw new Error('Mismatched quality receipt');
      }
      return record.status;
    },
  };
}
