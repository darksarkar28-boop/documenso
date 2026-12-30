import { prisma } from '@documenso/prisma';
import { EnvelopeType, WebhookTriggerEvents } from '@prisma/client';

import { mapEnvelopeToWebhookDocumentPayload, ZWebhookDocumentSchema } from '../../types/webhook-payload';
import type { EnvelopeIdOptions } from '../../utils/envelope';
import { authorizeEnvelopeWrite } from '../envelope/authorize-envelope-write';
import { getEnvelopeWhereInput } from '../envelope/get-envelope-by-id';
import { triggerWebhook } from '../webhooks/trigger/trigger-webhook';

export type DeleteTemplateOptions = {
  id: EnvelopeIdOptions;
  userId: number;
  teamId: number;
};

export const deleteTemplate = async ({ id, userId, teamId }: DeleteTemplateOptions) => {
  const { envelopeWhereInput } = await getEnvelopeWhereInput({
    id,
    type: EnvelopeType.TEMPLATE,
    userId,
    teamId,
  });

  const { team, ...templateToDelete } = await prisma.envelope.findUniqueOrThrow({
    where: envelopeWhereInput,
    include: {
      documentMeta: true,
      recipients: true,
      team: {
        select: {
          organisationId: true,
        },
      },
    },
  });

  const writeScope = await authorizeEnvelopeWrite({ ...templateToDelete, team }, userId);
  const deletedTemplate = await prisma.envelope.delete({
    where: {
      id: templateToDelete.id,
      AND: [envelopeWhereInput, writeScope],
    },
  });

  await triggerWebhook({
    event: WebhookTriggerEvents.TEMPLATE_DELETED,
    data: ZWebhookDocumentSchema.parse(mapEnvelopeToWebhookDocumentPayload(templateToDelete)),
    userId,
    teamId,
  });

  return deletedTemplate;
};
