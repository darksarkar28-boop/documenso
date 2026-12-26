import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../../prod-batch-1/shared_primitives';
import { f15CreateSchema, f15UpdateSchema, verifiedEvidence } from '../f15_ci_quality_suite';

it('binds CI evidence to one tenant, revision and report and refuses a caller asserted pass', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const contracts = [{ path: '/documents', method: 'GET', responseHash: 'a'.repeat(64) }];
  const report = f15CreateSchema.parse({
    commitSha: 'a'.repeat(40),
    suiteName: 'CI',
    baselineContracts: contracts,
    candidateContracts: contracts,
    idorProbes: [{ probeId: 'foreign', actorTenantId: 'one', targetTenantId: 'two', observedStatus: 403 }],
    p95LatencyMs: 100,
  });
  const signed = {
    ...report,
    evidenceSignature: sign(null, Buffer.from(canonicalJson({ tenantId: 'one', report })), privateKey).toString(
      'base64url',
    ),
  };
  expect(verifiedEvidence('one', signed, pem)).toBe(true);
  expect(verifiedEvidence('one', report, pem)).toBe(false);
  expect(verifiedEvidence('two', signed, pem)).toBe(false);
  expect(verifiedEvidence('one', { ...signed, p95LatencyMs: 1 }, pem)).toBe(false);
  expect(f15UpdateSchema.safeParse({ expectedVersion: 1, status: 'PASSED' }).success).toBe(false);
});
