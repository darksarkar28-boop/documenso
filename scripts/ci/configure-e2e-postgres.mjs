import { readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const match = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(process.argv[2] ?? '');
if (process.env.CI !== 'true' || !match || Number(match[1]) > 65535) {
  throw new Error('Expected a single loopback PostgreSQL binding from Docker Compose in CI');
}

const original = readFileSync('.env', 'utf8');
const names = ['NEXT_PRIVATE_DATABASE_URL', 'NEXT_PRIVATE_DIRECT_DATABASE_URL'];
const seen = new Set();
const updated = original.replace(/^(NEXT_PRIVATE_(?:DIRECT_)?DATABASE_URL)="([^"\r\n]+)"\r?$/gm, (_, name, raw) => {
  const url = new URL(raw);
  if (
    seen.has(name) ||
    url.protocol !== 'postgres:' ||
    url.host !== '127.0.0.1:54320' ||
    url.pathname !== '/documenso'
  ) {
    throw new Error('Expected the disposable database from .env.example');
  }
  seen.add(name);
  url.port = match[1];
  return name + '="' + url.href + '"';
});

const parsed = parseEnv(updated);
if (!names.every((name) => seen.has(name) && new URL(parsed[name]).host === match[0])) {
  throw new Error('Both Prisma connections must use the shard database');
}
writeFileSync('.env', updated);
