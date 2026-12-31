import type { Envelope, Prisma } from '@prisma/client';

import { envelopeWriteDecision } from '../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter';
import { AppError, AppErrorCode } from '../../errors/app-error';

type BoundEnvelope = Pick<Envelope, 'id' | 'type' | 'teamId'> & { team: { organisationId: string } };

// Resolve local authorization first. Never hold a database lock while asking
// the provider. Match the checked resource again in the mutation itself.
export const authorizeEnvelopeWrite = async (
  envelope: BoundEnvelope,
  userId: number,
): Promise<Prisma.EnvelopeWhereInput> => {
  const decision = await envelopeWriteDecision(envelope, userId);
  if (decision === 'LOCAL') {
    return {};
  }
  if (decision === 'UNAVAILABLE') {
    throw new AppError(AppErrorCode.RETRY_EXCEPTION, { message: 'OWN19_PROVIDER_UNAVAILABLE' });
  }
  if (decision !== 'ALLOWED') {
    throw new AppError(AppErrorCode.FORBIDDEN, { message: 'Envelope editor permission required' });
  }

  return {
    id: envelope.id,
    teamId: envelope.teamId,
    type: envelope.type,
    deletedAt: null,
    team: {
      organisationId: envelope.team.organisationId,
    },
  };
};
