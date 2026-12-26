import { prisma } from '@documenso/prisma';
import type { Batch12PrismaClientLike } from '../prisma_repositories';

export const createTestBatch12PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch12PrismaClientLike,
});
