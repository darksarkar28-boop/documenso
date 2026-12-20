import { prisma } from '@documenso/prisma';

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
  const secret =
    envSource.DOCUMENSO_PROD_SIGNING_SECRET ?? envSource.NEXT_PRIVATE_ENCRYPTION_KEY ?? envSource.NEXTAUTH_SECRET ?? '';

  if (secret.trim().length < 16) {
    throw new Error(
      'Missing or weak DOCUMENSO_PROD_SIGNING_SECRET / NEXT_PRIVATE_ENCRYPTION_KEY (minimum 16 characters required)',
    );
  }

  return secret;
};

export const createLiveDocumensoAuthGuard = (
  envSource: Record<string, string | undefined> = process.env,
): ProdAuthGuard => {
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

      return {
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
    findSessionMembership: async (sessionToken): Promise<ProdMembershipRecord | null> => {
      const session = await prisma.session.findFirst({
        where: {
          sessionToken,
        },
        include: {
          user: {
            include: {
              organisationMembers: {
                take: 1,
                include: {
                  organisationGroupMembers: {
                    include: {
                      group: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!session || session.expires.getTime() <= Date.now()) {
        return null;
      }

      const primaryOrg = session.user.organisationMembers[0];
      if (!primaryOrg) {
        return null;
      }

      const roles: ProdRole[] = primaryOrg.organisationGroupMembers.map((gm) => mapOrgRole(gm.group.organisationRole));

      return {
        userId: session.user.id,
        email: session.user.email,
        disabled: session.user.disabled,
        tenantId: primaryOrg.organisationId,
        roles: roles.length > 0 ? roles : ['member'],
      };
    },
    getSigningSecret: () => resolveValidatedSigningSecret(envSource),
  });
};
