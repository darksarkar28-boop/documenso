import { prisma } from '@documenso/prisma';
import type { Batch16PrismaClientLike } from '../prisma_repositories';

export const createTestBatch16PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch16PrismaClientLike,
});
