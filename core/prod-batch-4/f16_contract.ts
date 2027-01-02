export const SDK_SCHEMA_SHA256 = '0c490c8892e91fdce72e8e85152c0e15abec5ab530cce251e258f5415e8d27d6';
export const SDK_VERSION = '1.0.0';

// One wire format prevents the HTTP bridge from normalizing two keys to one.
export const validGrantIdempotencyKey = (value: string | undefined): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{8,256}$/.test(value);
