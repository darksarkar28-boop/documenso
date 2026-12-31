import { expect, it } from 'vitest';
import { signingAction, signingTarget } from '../../../sdk/embedded-signing';

it('keeps a recipient credential on the approved signing host and requires a live matching grant', () => {
  const host = 'https://example.org';
  const service = 'https://sign.example.org';
  const session = { parentOrigin: host, documentId: 'envA', expiresAt: 60, status: 'ACTIVE', scope: 'VIEW_AND_SIGN' };
  const target = (extra: Partial<typeof session> = {}, origin = service, token = 'recipient_1') =>
    signingTarget(origin, host, { ...session, ...extra }, 'envA', token, 1000);
  expect(target().href).toEqual(service + '/embed/sign/recipient_1');
  for (const change of [
    { status: 'PENDING' },
    { status: 'REVOKED' },
    { documentId: 'envB' },
    { expiresAt: 1 },
    { scope: 'COMPLETED_ONLY' },
    { parentOrigin: host + '.other.org' },
  ]) {
    expect(() => target(change)).toThrow();
  }
  for (const bad of ['http://sign.example.org', service + '?redirect=1', 'https://name:pass@sign.example.org', host]) {
    expect(() => target({}, bad)).toThrow();
  }
  expect(() => target({}, service, '../bad')).toThrow();
  expect(signingAction({ action: 'field-signed', data: { value: 'private' } })).toBe('field-signed');
  expect(signingAction({ action: 'redirect' })).toBeUndefined();
  expect(signingAction(null)).toBeUndefined();
});
