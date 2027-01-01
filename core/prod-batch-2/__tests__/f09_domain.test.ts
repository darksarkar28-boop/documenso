import { expect, it } from 'vitest';
import { evaluateRebacTupleDecision, type F09RebacDecisionInput, f09ConditionsSchema } from '../f09_rebac_isolation';

it('requires a trusted IP and independent MFA proof and rejects foreign tuple references', () => {
  const policy: F09RebacDecisionInput = {
    tenantId: 'a',
    namespace: 'team',
    objectId: 'a:x',
    subjectId: 'a:y',
    relation: 'viewer',
    subjectType: 'user',
    effect: 'ALLOW',
    conditions: { ipAllowlist: ['192.0.2.0/24', '2001:db8::/32'], requireMfa: true },
  };
  expect(evaluateRebacTupleDecision(policy).reasonCode).toBe('IP_DENIED');
  expect(evaluateRebacTupleDecision({ ...policy, trustedClientIp: '192.0.2.20' }).reasonCode).toBe('MFA_REQUIRED');
  const allowed = { ...policy, trustedClientIp: '2001:db8::1', mfaVerified: true };
  expect(evaluateRebacTupleDecision(allowed).allowed).toBe(true);
  expect(evaluateRebacTupleDecision({ ...allowed, subjectId: 'other:y' }).allowed).toBe(false);
  expect(evaluateRebacTupleDecision({ ...allowed, trustedClientIp: '192.0.3.1' }).allowed).toBe(false);
  expect(f09ConditionsSchema.safeParse({ ipAllowlist: ['192.0.2.1/33'] }).success).toBe(false);
});
