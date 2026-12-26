import { prisma } from '@documenso/prisma';
import type { Batch15PrismaClientLike } from '../prisma_repositories';

export const createTestBatch15PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch15PrismaClientLike,
});
