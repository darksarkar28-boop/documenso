import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { z as next } from 'zod/v4';

const requireFromTest = createRequire(import.meta.url);
const common: typeof z = requireFromTest('zod').z;
const commonNext: typeof next = requireFromTest('zod/v4').z;

describe.each([
  ['ESM', z, next],
  ['CommonJS', common, commonNext],
] as const)('collection validation via %s', (_, current, compatibility) => {
  it('rejects excessive lengths without validating the elements', async () => {
    const invalid = [null, null, null];
    for (const schema of [
      current.array(current.string()).max(2),
      current.array(current.string()).length(2),
      compatibility.array(compatibility.string()).max(2),
      compatibility.array(compatibility.string()).length(2),
    ]) {
      const result = await schema.safeParseAsync(invalid);
      expect(result.error?.issues.map((issue) => issue.code)).toEqual(['too_big']);
    }
    const set = current
      .set(current.string())
      .max(1)
      .safeParse(new Set([1, 2]));
    expect(set.error?.issues.map((issue) => issue.code)).toEqual(['too_big']);
  });

  it('bounds errors while retaining valid values and late failures across batches', async () => {
    const valid = Array.from({ length: 137 }, (_, i) => String(i));
    const invalid = Array.from({ length: 512 }, () => null);
    for (const schema of [current.array(current.string()), compatibility.array(compatibility.string())]) {
      expect(schema.parse(valid)).toEqual(valid);
      expect(await schema.parseAsync(valid)).toEqual(valid);
      expect(schema.safeParse(invalid).error?.issues).toHaveLength(64);
      expect((await schema.safeParseAsync(invalid)).error?.issues).toHaveLength(64);
      expect((await schema.safeParseAsync([...valid, null])).error?.issues[0].path).toEqual([137]);
    }
  });
});
