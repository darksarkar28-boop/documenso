import { randomInt, randomUUID } from 'node:crypto';
import { DEFAULT_DOCUMENT_EMAIL_SETTINGS } from '@documenso/lib/types/document-email';
import { prisma } from '@documenso/prisma';

export const seedStudioAdmin = async (tenantId: string) => {
  const user = await prisma.user.create({
    data: { email: `studio-${tenantId}@example.org`, emailVerified: new Date() },
  });
  const groupId = randomUUID();
  const org = await prisma.organisation.create({
    data: {
      id: tenantId,
      name: 'Disposable Studio test',
      url: `studio-${tenantId}`,
      type: 'ORGANISATION',
      owner: { connect: { id: user.id } },
      organisationClaim: {
        create: {
          id: randomUUID(),
          teamCount: 1,
          memberCount: 1,
          envelopeItemCount: 5,
          recipientCount: 5,
          envelopeContentCount: 5,
          envelopeContentImageCount: 5,
          flags: {},
          documentRateLimits: [],
          emailRateLimits: [],
          apiRateLimits: [],
        },
      },
      organisationGlobalSettings: {
        create: { id: randomUUID(), emailDocumentSettings: DEFAULT_DOCUMENT_EMAIL_SETTINGS },
      },
      organisationAuthenticationPortal: { create: { id: randomUUID() } },
      groups: { create: { id: groupId, type: 'INTERNAL_ORGANISATION', organisationRole: 'ADMIN' } },
    },
  });
  await prisma.organisationMember.create({
    data: {
      id: randomUUID(),
      userId: user.id,
      organisationId: tenantId,
      organisationGroupMembers: { create: { id: randomUUID(), groupId } },
    },
  });

  const cleanup = async () => {
    const teams = await prisma.team.findMany({
      where: { organisationId: tenantId },
      select: { teamGlobalSettingsId: true },
    });
    const envelopes = await prisma.envelope.findMany({
      where: { team: { organisationId: tenantId } },
      select: { documentMetaId: true },
    });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.documentMeta.deleteMany({ where: { id: { in: envelopes.map((e) => e.documentMetaId) } } });
    await prisma.teamGlobalSettings.deleteMany({ where: { id: { in: teams.map((t) => t.teamGlobalSettingsId) } } });
    await prisma.organisationClaim.delete({ where: { id: org.organisationClaimId } });
    await prisma.organisationGlobalSettings.delete({ where: { id: org.organisationGlobalSettingsId } });
    await prisma.organisationAuthenticationPortal.delete({ where: { id: org.organisationAuthenticationPortalId } });
  };
  return { user, groupId, cleanup };
};

export const needsEnvelope = (id: string) => ['R33-F01', 'R33-F03', 'R33-F04', 'R33-F06'].includes(id);

export const seedStudioEnvelope = async (tenantId: string, userId: number, featureId: string) => {
  const team = await prisma.team.create({
    data: {
      name: 'Studio sender',
      url: randomUUID(),
      organisation: { connect: { id: tenantId } },
      teamGlobalSettings: { create: { id: randomUUID() } },
    },
  });
  const base = {
    team: { connect: { id: team.id } },
    user: { connect: { id: userId } },
    title: 'Studio test envelope',
    signatureLevel: 'SES' as const,
    internalVersion: 2,
    documentMeta: { create: {} },
  };
  const number = randomInt(100000, 2100000000);
  const template =
    featureId === 'R33-F06'
      ? await prisma.envelope.create({
          data: {
            ...base,
            id: `envelope_${randomUUID()}`,
            type: 'TEMPLATE',
            secondaryId: `template_${number}`,
            source: 'TEMPLATE',
          },
        })
      : null;
  const signing = featureId === 'R33-F04' || featureId === 'R33-F01';
  const document = await prisma.envelope.create({
    data: {
      ...base,
      id: `envelope_${randomUUID()}`,
      type: 'DOCUMENT',
      secondaryId: `document_${number}`,
      status: signing ? 'PENDING' : 'DRAFT',
      source: template ? 'TEMPLATE' : 'DOCUMENT',
      templateId: template ? number : null,
      recipients: signing
        ? { create: { email: 'embedded-signer@acme.example', role: 'SIGNER', token: randomUUID(), sendStatus: 'SENT' } }
        : undefined,
    },
  });
  return { documentId: document.id, ...(template ? { templateId: template.id } : {}) };
};
