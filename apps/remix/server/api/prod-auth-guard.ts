import { validateSessionToken } from '@documenso/auth/server/lib/session/session';
import { formatSecureCookieName } from '@documenso/lib/constants/auth';
import { prisma } from '@documenso/prisma';
import { parseSigned } from 'hono/utils/cookie';

import {
  createProdAuthGuard,
  type ProdApiTokenLookupRecord,
  type ProdAuthGuard,
  type ProdMembershipRecord,
  type ProdRole,
} from '../../../../core/prod-foundation/prod_auth_guard';

const mapOrgRole = (role: string): ProdRole => {
  if (role === 'ADMIN') {
    return 'admin';
  }
  if (role === 'MANAGER') {
    return 'manager';
  }
  return 'member';
};

export const resolveValidatedSigningSecret = (envSource: Record<string, string | undefined>): string => {
  const secret = envSource.DOCUMENSO_PROD_SIGNING_SECRET ?? '';

  if (secret.trim().length < 32) {
    throw new Error('Missing or weak DOCUMENSO_PROD_SIGNING_SECRET (minimum 32 characters required)');
  }

  return secret;
};

export const createLiveDocumensoAuthGuard = (
  envSource: Record<string, string | undefined> = process.env,
): ProdAuthGuard => {
  const findMembership = async (userId: number, tenantId?: string) => {
    const memberships = await prisma.organisationMember.findMany({
      where: { userId, organisationId: tenantId },
      take: 2,
      include: { organisationGroupMembers: { include: { group: true } } },
    });
    if (memberships.length !== 1) {
      return null;
    }
    const member = memberships[0];
    const roles = member.organisationGroupMembers
      .filter(({ group }) => group.organisationId === member.organisationId)
      .map(({ group }) => mapOrgRole(group.organisationRole));
    return { tenantId: member.organisationId, roles };
  };
  return createProdAuthGuard({
    findApiTokenByHash: async (hashedToken): Promise<ProdApiTokenLookupRecord | null> => {
      const tokenRecord = await prisma.apiToken.findFirst({
        where: {
          token: hashedToken,
        },
        include: {
          team: {
            include: {
              organisation: {
                include: {
                  owner: {
                    select: {
                      id: true,
                      email: true,
                      disabled: true,
                    },
                  },
                },
              },
            },
          },
          user: {
            select: {
              id: true,
              email: true,
              disabled: true,
            },
          },
        },
      });

      if (!tokenRecord) {
        return null;
      }

      const user = tokenRecord.user ?? tokenRecord.team.organisation.owner;
      const membership = await findMembership(user.id, tokenRecord.team.organisationId);
      if (!membership) {
        return null;
      }
      return {
        roles: membership.roles,
        id: tokenRecord.id,
        token: tokenRecord.token,
        expires: tokenRecord.expires,
        teamId: tokenRecord.teamId,
        userId: tokenRecord.userId,
        team: {
          id: tokenRecord.team.id,
          organisationId: tokenRecord.team.organisationId,
          organisation: {
            id: tokenRecord.team.organisation.id,
            owner: {
              id: tokenRecord.team.organisation.owner.id,
              email: tokenRecord.team.organisation.owner.email,
              disabled: tokenRecord.team.organisation.owner.disabled,
            },
          },
        },
        user: tokenRecord.user
          ? {
              id: tokenRecord.user.id,
              email: tokenRecord.user.email,
              disabled: tokenRecord.user.disabled,
            }
          : null,
      };
    },
    resolveSessionCookie: async (cookie) => {
      const name = formatSecureCookieName('sessionId');
      if (!envSource.NEXTAUTH_SECRET) {
        return null;
      }
      const signed = await parseSigned(cookie, envSource.NEXTAUTH_SECRET, name);
      return signed[name] || null;
    },
    findSessionMembership: async (token, tenantId): Promise<ProdMembershipRecord | null> => {
      const { user, session } = await validateSessionToken(token);
      if (!session || session.isEmbed || !user || user.disabled) {
        return null;
      }
      const membership = await findMembership(user.id, tenantId);
      return membership ? { ...membership, userId: user.id, email: user.email, disabled: user.disabled } : null;
    },
    getSigningSecret: () => {
      const secret = envSource.DOCUMENSO_PROD_SIGNING_SECRET;
      return secret && secret.trim().length >= 32 ? secret : '';
    },
  });
};
