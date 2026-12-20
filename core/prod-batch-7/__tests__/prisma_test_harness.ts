import type {
  FeatureStateRow,
  PrismaModelDelegate,
  PrismaUsageLedgerDelegate,
  UsageLedgerRow,
} from '../../prod-batch-1/prisma_repositories';
import type { Batch7PrismaClientLike } from '../prisma_repositories';

const matchesWhere = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => {
  for (const [key, expected] of Object.entries(where)) {
    if (expected === null) {
      if (row[key] !== null) {
        return false;
      }
      continue;
    }

    if (row[key] !== expected) {
      return false;
    }
  }

  return true;
};

const createDelegate = (rows: FeatureStateRow[]): PrismaModelDelegate => {
  return {
    create: ({ data }) => {
      const now = new Date();
      const row: FeatureStateRow = {
        id: String(data.id),
        tenant_id: String(data.tenant_id),
        idempotency_key: String(data.idempotency_key),
        status: String(data.status),
        version: Number(data.version ?? 1),
        request_hash: String(data.request_hash),
        payload_json: data.payload_json,
        audit_checksum: String(data.audit_checksum),
        deleted_at: (data.deleted_at as Date | null | undefined) ?? null,
        created_at: now,
        updated_at: now,
      };
      rows.push(row);
      return Promise.resolve(row);
    },
    findFirst: ({ where }) => {
      const found = rows.find((row) => matchesWhere(row as unknown as Record<string, unknown>, where));
      return Promise.resolve(found ?? null);
    },
    findMany: ({ where, take }) => {
      const filtered = rows
        .filter((row) => matchesWhere(row as unknown as Record<string, unknown>, where))
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return Promise.resolve(typeof take === 'number' ? filtered.slice(0, take) : filtered);
    },
    updateMany: ({ where, data }) => {
      let count = 0;
      for (const row of rows) {
        if (matchesWhere(row as unknown as Record<string, unknown>, where)) {
          Object.assign(row, data, { updated_at: new Date() });
          count += 1;
        }
      }
      return Promise.resolve({ count });
    },
  };
};

export const createTestBatch7PrismaClient = (): {
  prismaClient: Batch7PrismaClientLike;
  ledgerRows: UsageLedgerRow[];
} => {
  const f31Rows: FeatureStateRow[] = [];
  const f32Rows: FeatureStateRow[] = [];
  const f33Rows: FeatureStateRow[] = [];
  const f34Rows: FeatureStateRow[] = [];
  const f35Rows: FeatureStateRow[] = [];
  const ledgerRows: UsageLedgerRow[] = [];

  const ledgerDelegate: PrismaUsageLedgerDelegate = {
    create: ({ data }) => {
      const row: UsageLedgerRow = {
        id: String(data.id),
        tenant_id: String(data.tenant_id),
        feature_code: String(data.feature_code),
        resource_id: String(data.resource_id),
        actor_id: String(data.actor_id),
        units_consumed: Number(data.units_consumed ?? 1),
        idempotency_key: String(data.idempotency_key),
        created_at: new Date(),
      };
      ledgerRows.push(row);
      return Promise.resolve(row);
    },
    findMany: ({ where, take }) => {
      const filtered = ledgerRows
        .filter((row) => matchesWhere(row as unknown as Record<string, unknown>, where))
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return Promise.resolve(typeof take === 'number' ? filtered.slice(0, take) : filtered);
    },
  };

  return {
    prismaClient: {
      documensoDeploymentReleaseMetaF31: createDelegate(f31Rows),
      documensoInstalledExtensionsF32: createDelegate(f32Rows),
      documensoI18nOverrideBundlesF33: createDelegate(f33Rows),
      documensoMobileSyncCursorsF34: createDelegate(f34Rows),
      documensoAutonomousAgentRunsF35: createDelegate(f35Rows),
      documensoProdUsageLedger: ledgerDelegate,
    },
    ledgerRows,
  };
};
