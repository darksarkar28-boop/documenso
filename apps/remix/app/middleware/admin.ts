import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import { isAdmin } from '@documenso/lib/utils/is-admin';
import { createContext, type MiddlewareFunction, redirect } from 'react-router';

export const adminActorId = createContext<number>();

export const adminMiddleware: MiddlewareFunction = async ({ request, context }, next) => {
  const { user } = await getOptionalSession(request);

  if (!user || !isAdmin(user)) {
    throw redirect('/');
  }

  context.set(adminActorId, user.id);
  return next();
};
