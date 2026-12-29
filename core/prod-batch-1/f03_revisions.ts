import { prisma } from '@documenso/prisma';
export type WatchedPlacement = { tenant: string; id: string; version: number };
export async function changedPlacements(watches: WatchedPlacement[]) {
  const changed = new Set<string>();
  for (let offset = 0; offset < watches.length; offset += 256) {
    const chunk = watches.slice(offset, offset + 256);
    const rows = await prisma.$queryRaw<{ tenant: string; id: string }[]>`
      SELECT w.tenant,w.id
      FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) AS w(tenant text,id text,version int)
      LEFT JOIN documenso_core_f03_state_f03 AS s
        ON s.tenant_id=w.tenant AND s.id=w.id AND s.deleted_at IS NULL
      WHERE s.version IS DISTINCT FROM w.version`;
    for (const row of rows) {
      changed.add(JSON.stringify([row.tenant, row.id]));
    }
  }
  return changed;
}
