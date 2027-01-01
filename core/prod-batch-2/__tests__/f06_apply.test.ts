import { it } from 'vitest';
import { checkLockedDraft } from './locked-draft';

it('locks and prefills all or none of the intended draft fields', async () => {
  await checkLockedDraft();
});
