import { AsyncLocalStorage } from 'node:async_hooks';

type MutationContext = {
  tenantId: string;
  actorId: string;
  expectedVersion?: number;
  conflict?: boolean;
  remaining: number;
  failed?: boolean;
};

export const mutations = new AsyncLocalStorage<MutationContext>();

export const getMutationContext = (tenantId: string) => {
  const context = mutations.getStore();
  if (context && context.tenantId !== tenantId) {
    throw new Error('Mutation tenant changed during request');
  }
  return context;
};
