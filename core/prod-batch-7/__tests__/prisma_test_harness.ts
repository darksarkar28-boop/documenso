import { prisma } from '@documenso/prisma';
import type { Batch7PrismaClientLike } from '../prisma_repositories';

export const createTestBatch7PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch7PrismaClientLike,
});
