import { prisma } from '@documenso/prisma';
import type { Batch5PrismaClientLike } from '../prisma_repositories';

export const createTestBatch5PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch5PrismaClientLike,
});
