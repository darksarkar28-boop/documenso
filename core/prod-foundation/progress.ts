import type { MiddlewareHandler } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { FeatureStateRepository, FeatureStateRow } from '../prod-batch-1/prisma_repositories';
import { type AuditTransition, verifyAuditChain } from '../prod-batch-1/shared_primitives';
import type { ProdAuthGuard } from './prod_auth_guard';

export const progressHistory = (row: FeatureStateRow): AuditTransition[] | null => {
  const payload = row.payload_json;
  if (!payload || typeof payload !== 'object' || !('auditChain' in payload) || !Array.isArray(payload.auditChain)) {
    return null;
  }
  const chain: AuditTransition[] = payload.auditChain;
  const head = chain.at(-1);
  if (
    !head ||
    chain.length !== row.version ||
    head.toStatus !== row.status ||
    head.auditChecksum !== row.audit_checksum ||
    !verifyAuditChain(chain).valid
  ) {
    return null;
  }
  return chain;
};

type Source = { authGuard: ProdAuthGuard; repository: FeatureStateRepository };

// Both aliases consume the same committed transitions. Reconnection does not
// depend on a process-local buffer or require an open database transaction.
export const progressStream =
  ({ authGuard, repository }: Source, feature: string): MiddlewareHandler =>
  async (c, next) => {
    if (!c.req.header('accept')?.toLowerCase().includes('text/event-stream')) {
      return next();
    }
    const authenticate = () =>
      authGuard.authenticate(
        {
          authorization: c.req.header('authorization'),
          apiKey: c.req.header('x-api-key'),
          cookie: c.req.header('cookie'),
          requestedTenantId: c.req.header('x-tenant-id'),
        },
        { requiredRole: 'viewer' },
      );
    const auth = await authenticate();
    if (!auth.ok) {
      return c.json({ code: auth.code, message: auth.message }, auth.status, auth.headers);
    }
    const { tenantId, actorId } = auth.principal;
    const id = c.req.param('id');
    if (!id) {
      return c.json({ code: 'NOT_FOUND' }, 404, auth.headers);
    }
    const raw = c.req.header('last-event-id') ?? '0';
    if (!/^(0|[1-9]\d{0,15})$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      return c.json({ code: 'INVALID_CURSOR' }, 400, auth.headers);
    }
    let cursor = Number(raw);
    const record = await repository.findByIdForTenant(tenantId, id);
    if (!record) {
      return c.json({ code: 'NOT_FOUND' }, 404, auth.headers);
    }
    const history = progressHistory(record);
    if (!history || cursor > history.length) {
      return c.json({ code: history ? 'CURSOR_AHEAD' : 'INVALID_AUDIT_CHAIN' }, 409, auth.headers);
    }
    const response = streamSSE(c, async (stream) => {
      const alive = () => !stream.aborted && !c.req.raw.signal.aborted;
      const deadline = Date.now() + 20000;
      let transitions = history;
      for (let poll = 1; alive() && Date.now() < deadline; poll++) {
        while (cursor < transitions.length && alive() && Date.now() < deadline) {
          const { toStatus: status, auditChecksum } = transitions[cursor];
          cursor++;
          await stream.writeSSE({
            event: 'transition',
            id: String(cursor),
            data: JSON.stringify({ feature, id, version: cursor, status, auditChecksum }),
          });
        }
        if (!alive()) {
          return;
        }
        if (poll % 8 === 0) {
          await stream.write(': keep-alive\n\n');
        }
        await stream.sleep(1000);
        if (!alive() || Date.now() >= deadline) {
          return;
        }
        const fresh = await authenticate();
        if (!fresh.ok || fresh.principal.tenantId !== tenantId || fresh.principal.actorId !== actorId) {
          return;
        }
        const current = await repository.findByIdForTenant(tenantId, id);
        if (!current || current.version < cursor) {
          return;
        }
        if (current.version === transitions.length && current.audit_checksum === transitions.at(-1)?.auditChecksum) {
          continue;
        }
        const updated = progressHistory(current);
        if (!updated || (cursor && updated[cursor - 1]?.auditChecksum !== transitions[cursor - 1]?.auditChecksum)) {
          return;
        }
        transitions = updated;
      }
    });
    response.headers.set('Cache-Control', 'private, no-store, no-transform');
    response.headers.set('X-Accel-Buffering', 'no');
    return response;
  };
