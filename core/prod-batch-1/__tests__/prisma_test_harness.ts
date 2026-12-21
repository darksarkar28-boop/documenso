import { prisma } from '@documenso/prisma';
import type { Batch1PrismaClientLike } from '../prisma_repositories';

export const createTestBatch1PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch1PrismaClientLike,
});
