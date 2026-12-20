import { Batch1ProductionConsole } from '~/components/prod-studio/batch-1-console';
import { Batch2ProductionConsole } from '~/components/prod-studio/batch-2-console';
import { Batch3ProductionConsole } from '~/components/prod-studio/batch-3-console';
import { Batch4ProductionConsole } from '~/components/prod-studio/batch-4-console';
import { Batch5ProductionConsole } from '~/components/prod-studio/batch-5-console';
import { Batch6ProductionConsole } from '~/components/prod-studio/batch-6-console';
import { Batch7ProductionConsole } from '~/components/prod-studio/batch-7-console';
import { Batch8ProductionConsole } from '~/components/prod-studio/batch-8-console';
import { Batch9ProductionConsole } from '~/components/prod-studio/batch-9-console';
import { Batch10ProductionConsole } from '~/components/prod-studio/batch-10-console';
import { Batch11ProductionConsole } from '~/components/prod-studio/batch-11-console';
import { Batch12ProductionConsole } from '~/components/prod-studio/batch-12-console';
import { Batch13ProductionConsole } from '~/components/prod-studio/batch-13-console';
import { Batch14ProductionConsole } from '~/components/prod-studio/batch-14-console';
import { Batch15ProductionConsole } from '~/components/prod-studio/batch-15-console';
import { Batch16ProductionConsole } from '~/components/prod-studio/batch-16-console';

export type ProdStudioMetaEntry = {
  readonly title: string;
};

export function meta(): readonly ProdStudioMetaEntry[] {
  return [{ title: 'Production Studio · Batch 1–16 — Documenso' }];
}

export default function ProdStudioRoute() {
  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-4 py-6">
      <Batch1ProductionConsole />
      <Batch2ProductionConsole />
      <Batch3ProductionConsole />
      <Batch4ProductionConsole />
      <Batch5ProductionConsole />
      <Batch6ProductionConsole />
      <Batch7ProductionConsole />
      <Batch8ProductionConsole />
      <Batch9ProductionConsole />
      <Batch10ProductionConsole />
      <Batch11ProductionConsole />
      <Batch12ProductionConsole />
      <Batch13ProductionConsole />
      <Batch14ProductionConsole />
      <Batch15ProductionConsole />
      <Batch16ProductionConsole />
    </main>
  );
}
