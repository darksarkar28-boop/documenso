import { NEXT_PRIVATE_SIGNING_TIMESTAMP_AUTHORITY } from '@documenso/lib/constants/app';
import { HttpTimestampAuthority } from '@libpdf/core';
import { once } from 'remeda';

export const parseTimestampAuthorityUrls = (setting?: string): string[] => {
  if (!setting) {
    return [];
  }

  return setting.split(',').map((entry) => {
    const url = entry.trim();

    // Invalid configuration must not silently downgrade signing to an untimestamped signature.
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
      throw new Error('Invalid URL in NEXT_PRIVATE_SIGNING_TIMESTAMP_AUTHORITY');
    }

    return url;
  });
};

const setupTimestampAuthorities = once(() =>
  parseTimestampAuthorityUrls(NEXT_PRIVATE_SIGNING_TIMESTAMP_AUTHORITY()).map((url) => new HttpTimestampAuthority(url)),
);

export const getTimestampAuthority = () => {
  const authorities = setupTimestampAuthorities();

  if (authorities.length === 0) {
    return null;
  }

  // Pick a random authority
  return authorities[Math.floor(Math.random() * authorities.length)];
};
