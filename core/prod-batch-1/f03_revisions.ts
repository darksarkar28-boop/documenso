import { prisma } from '@documenso/prisma';
export type WatchedPlacement = { tenant: string; id: string; version: number };
export async function changedPlacements(watches: WatchedPlacement[]) {
  const changed = new Set<string>();
  if (watches.length === 1) {
    // The common case is dozens of clients editing the same document.
    // Reuse the indexed scalar lookup without constructing a JSON recordset.
    const { tenant, id, version } = watches[0];
    const [row] = await prisma.$queryRaw<{ version: number }[]>`
      SELECT version FROM documenso_core_f03_state_f03
       WHERE id=${id} AND tenant_id=${tenant} AND deleted_at IS NULL`;
    if (row?.version !== version) {
      changed.add(JSON.stringify([tenant, id]));
    }
    return changed;
  }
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
