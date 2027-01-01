import { getOptionalSession } from '@documenso/auth/server/lib/utils/get-session';
import type { User } from '@prisma/client';
import { createContext, type MiddlewareFunction, redirect } from 'react-router';

// The identity is scoped to one router request. Child middleware must never
// reuse an actor or a session decision from another navigation.
export const authenticatedActor = createContext<Pick<User, 'id' | 'roles' | 'disabled'> | null>(null);

/**
 * Gate for the `_authenticated+` route tree. Lives in middleware rather than the
 * layout loader so it also runs when single fetch requests a subset of loaders
 * via `?_routes=`.
 *
 * Embed sessions only exist to sign inside an iframe and are treated as signed
 * out here.
 */
export const authenticatedMiddleware: MiddlewareFunction = async ({ request, context }, next) => {
  const { session, user } = await getOptionalSession(request);

  if (!session || !user || session.isEmbed) {
    throw redirect('/signin');
  }

  context.set(authenticatedActor, { id: user.id, roles: user.roles, disabled: user.disabled });
  return next();
};
