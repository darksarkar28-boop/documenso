import { prisma } from '@documenso/prisma';
import type { Batch6PrismaClientLike } from '../prisma_repositories';

export const createTestBatch6PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch6PrismaClientLike,
});
