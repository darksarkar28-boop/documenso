import { prisma } from '@documenso/prisma';
import type { FeatureStateRepository } from '../../../../../core/prod-batch-1/prisma_repositories';
import type { F06PayloadState } from '../../../../../core/prod-batch-2/f06_dynamic_fields';
import {
  type Batch2PrismaClientLike,
  createBatch2PrismaRepositories,
} from '../../../../../core/prod-batch-2/prisma_repositories';

type Change = Parameters<FeatureStateRepository['updateWithOptimisticLock']>[0];
class IneligibleField extends Error {}

// A single transaction commits the versioned plan and every prefill together.
// Never create a field, change a signer's input, or partially apply a plan.
export const applyToDraft = async (input: Change, actorId: string) => {
  const payload = input.payloadJson as unknown as F06PayloadState;
  const reject = { ok: false as const, reason: 'INELIGIBLE_DRAFT' as const };
  const visible = payload.evaluatedFields.filter((field) => field.visible);
  if (!visible.length || visible.some((field) => !Number.isFinite(field.value))) {
    return reject;
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        const tenant = input.tenantId;
        const owner = {
          userId: Number(actorId),
          deletedAt: null,
          team: { organisationId: tenant },
          user: {
            disabled: false,
            organisationMember: {
              some: {
                organisationId: tenant,
                organisationGroupMembers: {
                  some: { group: { organisationId: tenant, organisationRole: 'ADMIN' as const } },
                },
              },
            },
          },
        };
        await tx.$queryRaw`SELECT id FROM "Envelope" WHERE id IN (${payload.documentId}, ${payload.templateId}) ORDER BY id FOR UPDATE`;
        const draft = await tx.envelope.findFirst({
          where: { ...owner, id: payload.documentId, type: 'DOCUMENT', status: 'DRAFT' },
          select: { id: true, teamId: true, templateId: true },
        });
        if (!draft?.templateId) {
          return reject;
        }
        const template = await tx.envelope.findFirst({
          where: {
            ...owner,
            id: payload.templateId,
            teamId: draft.teamId,
            type: 'TEMPLATE',
            secondaryId: `template_${draft.templateId}`,
          },
          select: { id: true },
        });
        if (!template) {
          return reject;
        }
        const fields = await tx.field.findMany({
          where: { envelopeId: draft.id, externalId: { in: payload.evaluatedFields.map((f) => f.key) } },
          select: { id: true, externalId: true, type: true, inserted: true, customText: true, fieldMeta: true },
        });
        // A hidden output must never leave a previously supplied value on a PDF.
        if (fields.length !== visible.length) {
          return reject;
        }
        const changes = visible.map((output) => {
          const match = fields.filter((field) => field.externalId === output.key);
          const field = match[0];
          const meta = field?.fieldMeta;
          if (
            match.length !== 1 ||
            field.type !== 'NUMBER' ||
            field.inserted ||
            field.customText ||
            !meta ||
            meta.type !== 'number' ||
            !meta.readOnly ||
            meta.value ||
            output.value === null ||
            (meta.minValue != null && output.value < meta.minValue) ||
            (meta.maxValue != null && output.value > meta.maxValue)
          ) {
            throw new IneligibleField();
          }
          return { id: field.id, value: String(output.value), meta };
        });
        const bound = {
          $transaction: <T>(work: (client: typeof tx) => Promise<T>) => work(tx),
        } as unknown as Batch2PrismaClientLike;
        const saved = await createBatch2PrismaRepositories(bound).f06.updateWithOptimisticLock(input);
        if (!saved.ok) {
          return saved;
        }
        for (const { id, value, meta } of changes) {
          const result = await tx.field.updateMany({
            where: { id, envelopeId: draft.id, inserted: false, customText: '', type: 'NUMBER' },
            data: { inserted: true, customText: value, fieldMeta: { ...meta, value } },
          });
          if (result.count !== 1) {
            throw new IneligibleField();
          }
        }
        return saved;
      },
      { isolationLevel: 'Serializable' },
    );
  } catch (error) {
    if (error instanceof IneligibleField || (error instanceof Error && 'code' in error && error.code === 'P2034')) {
      return reject;
    }
    throw error;
  }
};
