import {
  createFeatureStateRepository,
  type PrismaModelDelegate,
  type PrismaUsageLedgerDelegate,
  type Transactional,
} from '../prod-batch-1/prisma_repositories';

export type Batch5PrismaClientLike = Transactional<{
  documensoPerfBenchmarkRunsF21: PrismaModelDelegate;
  documensoCollabCrdtSnapshotsF22: PrismaModelDelegate;
  documensoReportSchedulesF23: PrismaModelDelegate;
  documensoDocumentExportJobsF24: PrismaModelDelegate;
  documensoExperimentAssignmentsF25: PrismaModelDelegate;
  documensoProdUsageLedger: PrismaUsageLedgerDelegate;
}>;

export type Batch5ModelKey =
  | 'documensoPerfBenchmarkRunsF21'
  | 'documensoCollabCrdtSnapshotsF22'
  | 'documensoReportSchedulesF23'
  | 'documensoDocumentExportJobsF24'
  | 'documensoExperimentAssignmentsF25';

export const createBatch5PrismaRepositories = (prismaClient: Batch5PrismaClientLike) => {
  return {
    f21: createFeatureStateRepository(prismaClient, 'documensoPerfBenchmarkRunsF21', 'R33-F21'),
    f22: createFeatureStateRepository(prismaClient, 'documensoCollabCrdtSnapshotsF22', 'R33-F22'),
    f23: createFeatureStateRepository(prismaClient, 'documensoReportSchedulesF23', 'R33-F23'),
    f24: createFeatureStateRepository(prismaClient, 'documensoDocumentExportJobsF24', 'R33-F24'),
    f25: createFeatureStateRepository(prismaClient, 'documensoExperimentAssignmentsF25', 'R33-F25'),
  };
};
