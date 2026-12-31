import { deserialize, serialize } from 'node:v8';
import { AppError, AppErrorCode } from '@documenso/lib/errors/app-error';
import { prisma } from '@documenso/prisma';
import { Prisma } from '@prisma/client';
import { singleflight } from '../prod-batch-5/f21_edge_caching';
import { isFeatureEnabled } from '../prod-foundation/feature-access';

// This view excludes recipient tokens, envelope auth options, passwords, PDF
// bytes and unrelated owner data. Only verified platform admins may load it.
const readDocument = async (id: string, teamId: number, organisationId: string) => {
  const document = await prisma.envelope.findFirst({
    where: { id, teamId, team: { organisationId }, type: 'DOCUMENT' },
    select: {
      id: true,
      secondaryId: true,
      title: true,
      status: true,
      userId: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      completedAt: true,
      recipients: {
        orderBy: { id: 'asc' },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          signingStatus: true,
          signedAt: true,
          sendStatus: true,
          readStatus: true,
          signingOrder: true,
          fields: {
            orderBy: { id: 'asc' },
            select: {
              id: true,
              type: true,
              inserted: true,
              customText: true,
              signature: { select: { typedSignature: true, signatureImageAsBase64: true } },
            },
          },
        },
      },
    },
  });
  if (!document) {
    throw new AppError(AppErrorCode.NOT_FOUND);
  }
  return document;
};

type Environment = Record<string, string | undefined>;
type Revision = { id: string; teamId: number; organisationId: string; revision: string };

// Every read checks live admin eligibility and all tuples displayed by the
// page. A signature or recipient can change without touching the envelope.
// PostgreSQL owns the tenant mapping, never the request or the cache.
function readRevisions(ids: string[], actorId: number) {
  return prisma.$queryRaw<Revision[]>`
    SELECT e.id,e."teamId",t."organisationId",
       concat_ws('/', e.xmin::text,e.ctid::text,related.revisions) AS revision
    FROM "Envelope" e JOIN "Team" t ON t.id=e."teamId"
    JOIN LATERAL (
         SELECT string_agg(concat_ws(':',r.id,r.xmin::text,r.ctid::text,
           f.id,f.xmin::text,f.ctid::text,s.id,s.xmin::text,s.ctid::text), ',' ORDER BY r.id,f.id) AS revisions
         FROM "Recipient" r
         LEFT JOIN "Field" f ON f."recipientId"=r.id
         LEFT JOIN "Signature" s ON s."fieldId"=f.id
         WHERE r."envelopeId"=e.id
         HAVING bool_and((f.id IS NULL OR f."envelopeId"=e.id)
                      AND (s.id IS NULL OR s."recipientId"=r.id)) IS NOT FALSE
    ) AS related ON true
    WHERE e.id IN (${Prisma.join(ids)}) AND e.type='DOCUMENT'
      AND EXISTS (SELECT 1 FROM "User" u WHERE u.id=${actorId}
                    AND NOT u.disabled AND 'ADMIN'=ANY(u.roles))`;
}

type PendingRead = {
  id: string;
  resolve: (revision: Revision) => void;
  reject: (error: unknown) => void;
};
const pending = new Map<number, PendingRead[]>();

// Combine only requests already waiting for this actor. Detach the batch
// before the query starts so a later request always sees a fresh DB decision.
function currentRevision(id: string, actorId: number) {
  return new Promise<Revision>((resolve, reject) => {
    const existing = pending.get(actorId);
    if (existing && existing.length < 32) {
      existing.push({ id, resolve, reject });
      return;
    }
    const batch = [{ id, resolve, reject }];
    pending.set(actorId, batch);
    setImmediate(async () => {
      if (pending.get(actorId) === batch) {
        pending.delete(actorId);
      }
      try {
        const ids = [...new Set(batch.map((entry) => entry.id))];
        const rows = await readRevisions(ids, actorId);
        const byId = new Map(rows.map((row) => [row.id, row]));
        for (const entry of batch) {
          const row = byId.get(entry.id);
          if (row) {
            entry.resolve(row);
          } else {
            entry.reject(new AppError(AppErrorCode.NOT_FOUND));
          }
        }
      } catch (error) {
        for (const entry of batch) {
          entry.reject(error);
        }
      }
    });
  });
}

// Keep private data local to this worker. Never put signatures or personal
// data into shared Redis or an edge response. Deserialize a fresh copy per read.
const cache = new Map<string, { data: Buffer; expires: number; expiry: NodeJS.Timeout }>();
const loadOnce = singleflight<Buffer>();
function discard(key: string) {
  const old = cache.get(key);
  if (old) {
    clearTimeout(old.expiry);
    cache.delete(key);
  }
}

type AdminDocument = Awaited<ReturnType<typeof readDocument>>;

// A projection spans several Prisma statements. Never release or cache data
// if access, tenancy or the displayed rows changed during that read.
async function verifiedDocument(actorId: number, current: Revision): Promise<AdminDocument> {
  const { id, teamId, organisationId, revision } = current;
  const document = await readDocument(id, teamId, organisationId);
  const fresh = await currentRevision(id, actorId);
  if (fresh.teamId !== teamId || fresh.organisationId !== organisationId || fresh.revision !== revision) {
    throw new AppError(AppErrorCode.NOT_FOUND);
  }
  return document;
}

// Resolve authorization before the HTTP headers can be committed. Only the
// private projection can be deferred, never the admin or organisation check.
export async function loadAdminDocument(id: string, actorId: number, env: Environment = process.env) {
  const current = await currentRevision(id, actorId);
  if (!isFeatureEnabled(env, 'R33-F21', current.organisationId)) {
    return { envelope: await verifiedDocument(actorId, current) };
  }
  const envelope = privateView(actorId, current);
  // Other matched loaders can still be running when this rejects. Observe
  // rejection now, and return the original promise for the route boundary.
  if (envelope instanceof Promise) {
    void envelope.catch(() => undefined);
  }
  return { envelope };
}

export async function getAdminDocument(
  id: string,
  actorId: number,
  env: Environment = process.env,
): Promise<AdminDocument> {
  return (await loadAdminDocument(id, actorId, env)).envelope;
}

function privateView(actorId: number, current: Revision): AdminDocument | Promise<AdminDocument> {
  const { id, teamId, organisationId, revision } = current;
  const load = () => verifiedDocument(actorId, current);
  if (revision.length > 32768) {
    return load();
  }
  const key = JSON.stringify([organisationId, teamId, actorId, id, revision]);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) {
    cache.delete(key);
    cache.set(key, hit);
    return deserialize(hit.data);
  }
  discard(key);
  return loadOnce(key, async () => {
    const data = serialize(await load());
    if (data.length <= 256 * 1024) {
      const oldest = cache.keys().next().value;
      if (cache.size >= 32 && oldest !== undefined) {
        discard(oldest);
      }
      const expiry = setTimeout(() => cache.delete(key), 3000);
      expiry.unref();
      cache.set(key, { data, expires: Date.now() + 3000, expiry });
    }
    return data;
  }).then((bytes) => deserialize(bytes));
}
