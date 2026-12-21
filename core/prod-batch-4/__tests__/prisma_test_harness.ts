import { prisma } from '@documenso/prisma';
import type { Batch4PrismaClientLike } from '../prisma_repositories';

export const createTestBatch4PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch4PrismaClientLike,
});
