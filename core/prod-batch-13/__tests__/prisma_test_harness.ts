import { prisma } from '@documenso/prisma';
import type { Batch13PrismaClientLike } from '../prisma_repositories';

export const createTestBatch13PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch13PrismaClientLike,
});
