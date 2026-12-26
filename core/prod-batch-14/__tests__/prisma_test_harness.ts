import { prisma } from '@documenso/prisma';
import type { Batch14PrismaClientLike } from '../prisma_repositories';

export const createTestBatch14PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch14PrismaClientLike,
});
