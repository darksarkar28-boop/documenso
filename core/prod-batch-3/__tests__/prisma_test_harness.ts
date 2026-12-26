import { prisma } from '@documenso/prisma';
import type { Batch3PrismaClientLike } from '../prisma_repositories';

export const createTestBatch3PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch3PrismaClientLike,
});
