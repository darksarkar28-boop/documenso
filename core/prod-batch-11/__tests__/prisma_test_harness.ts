import { prisma } from '@documenso/prisma';
import type { Batch11PrismaClientLike } from '../prisma_repositories';

export const createTestBatch11PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch11PrismaClientLike,
});
