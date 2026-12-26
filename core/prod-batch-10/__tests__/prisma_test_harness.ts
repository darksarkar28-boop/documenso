import { prisma } from '@documenso/prisma';
import type { Batch10PrismaClientLike } from '../prisma_repositories';

export const createTestBatch10PrismaClient = () => ({
  prismaClient: prisma as unknown as Batch10PrismaClientLike,
});
