import { getSession } from '@documenso/auth/server/lib/utils/get-session';
import { useSession } from '@documenso/lib/client-only/providers/session';
import { prisma } from '@documenso/prisma';
import { useSearchParams } from 'react-router';
import { features } from '~/components/prod-studio/features';
import { StudioConsole } from '~/components/prod-studio/studio-console';
import { isFeatureEnabled } from '../../../../../core/prod-foundation/feature-access';

import type { Route } from './+types/prod-studio';

export const meta = () => [{ title: 'Production Studio · Documenso' }];

export const loader = async ({ request }: Route.LoaderArgs) => {
  const { user } = await getSession(request);
  const memberships = await prisma.organisationMember.findMany({
    where: { userId: user.id },
    select: {
      organisationId: true,
      organisationGroupMembers: { select: { group: { select: { organisationRole: true, organisationId: true } } } },
    },
  });
  const enabled: Record<string, string[]> = {};
  for (const { organisationId, organisationGroupMembers } of memberships) {
    if (
      organisationGroupMembers.some(
        ({ group }) => group.organisationId === organisationId && group.organisationRole === 'ADMIN',
      )
    ) {
      enabled[organisationId] = features
        .filter((feature) => isFeatureEnabled(process.env, feature.id, organisationId))
        .map((feature) => feature.id);
    }
  }
  return { enabled };
};

export default function ProdStudioRoute({ loaderData }: Route.ComponentProps) {
  const { organisations } = useSession();
  const [params, setParams] = useSearchParams();
  const tenant = organisations.find((org) => org.id === params.get('organisation')) ?? organisations[0];
  const enabled = tenant ? (loaderData.enabled[tenant.id] ?? []) : [];
  const feature =
    features.find((item) => item.id === params.get('feature')) ??
    features.find((item) => enabled.includes(item.id)) ??
    features[0];
  if (!tenant) {
    return <p role="status">Join an organisation to use Production Studio.</p>;
  }
  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6">
      <h1 className="font-semibold text-2xl">Production Studio</h1>
      <div className="flex flex-wrap gap-4">
        <label className="flex flex-col gap-1">
          Organisation
          <select
            className="rounded border bg-background p-2"
            value={tenant.id}
            onChange={(e) => setParams({ organisation: e.target.value, feature: feature.id })}
          >
            {organisations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Feature
          <select
            className="max-w-full rounded border bg-background p-2"
            value={feature.id}
            onChange={(e) => setParams({ organisation: tenant.id, feature: e.target.value })}
          >
            {features.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id} · {item.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {enabled.includes(feature.id) ? (
        <StudioConsole key={JSON.stringify([tenant.id, feature.id])} activeFeature={feature} tenantId={tenant.id} />
      ) : (
        <p role="status">{feature.name} is unavailable in this deployment.</p>
      )}
    </main>
  );
}
