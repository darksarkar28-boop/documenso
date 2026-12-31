import { expect, it } from 'vitest';
import { isAllowedWebhook } from '../f13_cloudevents_bridge';

it('allows only the configured origin without credentials, redirects in the authority or literal IPs', () => {
  const approved = ['https://example.org'];
  expect(isAllowedWebhook('https://example.org/hook', approved)).toBe(true);
  for (const url of [
    'http://example.org',
    'https://example.org.internal',
    'https://example.org@elsewhere.org',
    'https://example.org/?token=x',
    'https://example.org:8443',
    'https://127.0.0.1',
    'https://[::1]',
  ]) {
    expect(isAllowedWebhook(url, approved)).toBe(false);
  }
  expect(isAllowedWebhook('https://127.0.0.1', ['https://127.0.0.1'])).toBe(false);
});
