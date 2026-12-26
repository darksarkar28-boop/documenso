import { prisma } from '@documenso/prisma';
import type { Batch9PrismaClientLike } from '../prisma_repositories';

export const createTestBatch9PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch9PrismaClientLike,
});
