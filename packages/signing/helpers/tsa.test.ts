import { describe, expect, it } from 'vitest';

import { parseTimestampAuthorityUrls } from './tsa';

describe('timestamp authority configuration', () => {
  it('allows opting out only by omitting the setting or leaving it empty', () => {
    expect(parseTimestampAuthorityUrls()).toEqual([]);
    expect(parseTimestampAuthorityUrls('')).toEqual([]);
  });

  it('trims each authority while retaining endpoint paths and query parameters', () => {
    expect(parseTimestampAuthorityUrls(' https://a.example.org/tsa?profile=1 , http://b.example.org/ts ')).toEqual([
      'https://a.example.org/tsa?profile=1',
      'http://b.example.org/ts',
    ]);
  });

  it('rejects a malformed list before choosing any authority and keeps credentials out of the error', () => {
    for (const setting of [
      '   ',
      ',',
      'https://a.example.org,',
      'https://',
      'file:///tmp/tsa',
      'https://a.example.org, bad?secret=private',
    ]) {
      expect(() => parseTimestampAuthorityUrls(setting)).toThrowError(
        new Error('Invalid URL in NEXT_PRIVATE_SIGNING_TIMESTAMP_AUTHORITY'),
      );
    }
  });
});
