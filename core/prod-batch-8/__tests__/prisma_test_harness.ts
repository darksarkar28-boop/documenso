import { prisma } from '@documenso/prisma';
import type { Batch8PrismaClientLike } from '../prisma_repositories';

export const createTestBatch8PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch8PrismaClientLike,
});
