import { prisma } from '@documenso/prisma';
import type { Batch2PrismaClientLike } from '../prisma_repositories';

export const createTestBatch2PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch2PrismaClientLike,
});
