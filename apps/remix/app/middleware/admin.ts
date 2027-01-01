import { isAdmin } from '@documenso/lib/utils/is-admin';
import { createContext, type MiddlewareFunction, redirect } from 'react-router';

import { authenticatedActor } from './authenticated';

export const adminActorId = createContext<number>();

export const adminMiddleware: MiddlewareFunction = async ({ context }, next) => {
  const user = context.get(authenticatedActor);

  if (!user || user.disabled || !isAdmin(user)) {
    throw redirect('/');
  }

  context.set(adminActorId, user.id);
  const response = await next();
  if (response instanceof Response) {
    response.headers.set('Cache-Control', 'private, no-store');
  }
  return response;
};
