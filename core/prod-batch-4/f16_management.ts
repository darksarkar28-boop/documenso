import { once } from 'node:events';
import { prisma } from '@documenso/prisma';
import { type handleServerStreamingCall, type handleUnaryCall, type Metadata, status } from '@grpc/grpc-js';
import { Hono } from 'hono';
import { createLiveDocumensoAuthGuard } from '../../apps/remix/server/api/prod-auth-guard';
import { createLiveF16Route } from '../../apps/remix/server/api/prod-batch-4/f16-mount';
import { F16_DEDICATED_BASE_PATH } from '../../apps/remix/server/api/prod-batch-4/f16-sdk-api-grants';
import { readGrantTransition } from '../../sdk/v1/grant-transition';
import { postgresTenantPolicy, protectProductionMutations } from '../prod-foundation/tenant-policy';
import { validGrantIdempotencyKey } from './f16_contract';
import type { publicGrant } from './f16_sdk_api_grants';

export function header(metadata: Metadata, name: string) {
  const values = metadata.get(name);
  return values.length === 1 && typeof values[0] === 'string' && !values[0].includes(',') ? values[0] : undefined;
}

type Input = {
  id?: string;
  limit?: number;
  expectedVersion?: number;
  afterVersion?: number;
  idempotencyKey?: string;
  grantName?: string;
  sdkLanguage?: string;
  scopes?: string[];
  apiVersion?: string;
  rateLimitPerMin?: number;
  expiresInDays?: number;
  openApiSchemaSha256?: string;
  note?: string;
  status?: string;
};
type GrantView = ReturnType<typeof publicGrant>;
type Result = { record: GrantView; replayed?: boolean; auditValid?: boolean; issuedKey?: string };
type Operation = 'list' | 'get' | 'create' | 'update' | 'delete' | 'watch';

function toWire(row: GrantView) {
  const data = row.payload_json;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    version: row.version,
    status: row.status,
    auditChecksum: row.audit_checksum,
    grantName: data.grantName,
    sdkLanguage: data.sdkLanguage,
    scopes: data.scopes,
    apiVersion: data.apiVersion,
    rateLimitPerMin: data.rateLimitPerMin,
    expiresAt: data.expiresAt,
    note: data.note,
    contractFingerprint: data.contractFingerprint,
    openApiSchemaSha256: data.openApiSchemaSha256,
  };
}

const codes: Record<number, status> = {
  400: status.INVALID_ARGUMENT,
  401: status.UNAUTHENTICATED,
  403: status.PERMISSION_DENIED,
  404: status.NOT_FOUND,
  409: status.ABORTED,
  413: status.RESOURCE_EXHAUSTED,
  422: status.INVALID_ARGUMENT,
  428: status.FAILED_PRECONDITION,
  429: status.RESOURCE_EXHAUSTED,
};
const errorFor = (http: number) => ({ code: codes[http] ?? status.UNAVAILABLE, details: 'Grant operation failed' });

// Share the mounted HTTP stack, including principal resolution, tenant admission,
// optimistic locking, audit validation and the cursor-based progress feed.
export function grantManagement(env: Record<string, string | undefined>) {
  const app = new Hono();
  app.use(
    '/api/v2/documenso/*',
    protectProductionMutations(createLiveDocumensoAuthGuard(env), postgresTenantPolicy(prisma)),
  );
  app.route('/api/v2', createLiveF16Route(env));

  function forward(op: Operation, input: Input, metadata: Metadata, signal?: AbortSignal) {
    const authorization = header(metadata, 'authorization');
    const tenant = header(metadata, 'x-tenant-id');
    if (!authorization || !tenant) {
      return new Response(null, { status: 401 });
    }
    const headers = new Headers({ authorization, 'x-tenant-id': tenant, 'content-type': 'application/json' });
    let path = '/api/v2' + F16_DEDICATED_BASE_PATH;
    let method = 'GET';
    let body: string | undefined;
    if (op === 'list') {
      if (input.limit !== undefined) {
        if (input.limit < 1) {
          return new Response(null, { status: 400 });
        }
        path += '?limit=' + input.limit;
      }
    } else if (op === 'create') {
      const {
        idempotencyKey,
        grantName,
        sdkLanguage,
        scopes,
        apiVersion,
        rateLimitPerMin,
        expiresInDays,
        openApiSchemaSha256,
      } = input;
      if (!validGrantIdempotencyKey(idempotencyKey)) {
        return new Response(null, { status: 400 });
      }
      headers.set('idempotency-key', idempotencyKey);
      method = 'POST';
      body = JSON.stringify({
        grantName,
        sdkLanguage,
        scopes,
        apiVersion,
        rateLimitPerMin,
        expiresInDays,
        openApiSchemaSha256,
      });
    } else {
      if (!input.id || !/^[a-zA-Z0-9_-]{1,160}$/.test(input.id)) {
        return new Response(null, { status: 400 });
      }
      path += '/' + input.id;
      if (op === 'watch') {
        path += '/events';
        headers.set('accept', 'text/event-stream');
        headers.set('last-event-id', String(input.afterVersion ?? 0));
      } else if (op === 'update' || op === 'delete') {
        const { expectedVersion, status, scopes, note } = input;
        if (!expectedVersion) {
          return new Response(null, { status: 428 });
        }
        headers.set('if-match', '"' + expectedVersion + '"');
        method = op === 'delete' ? 'DELETE' : 'PATCH';
        if (op === 'update') {
          body = JSON.stringify({ expectedVersion, status, scopes, note });
        }
      }
    }
    return app.request(path, { method, headers, body, signal });
  }

  const unary =
    (op: Exclude<Operation, 'watch'>): handleUnaryCall<Input, object> =>
    async (call, done) => {
      try {
        const response = await forward(op, call.request, call.metadata);
        if (!response.ok) {
          done(errorFor(response.status));
          return;
        }
        if (op === 'list') {
          const { items } = (await response.json()) as { items: GrantView[] };
          done(null, { items: items.map(toWire) });
        } else if (op === 'delete') {
          const { deleted, ledgerPreserved } = (await response.json()) as {
            deleted: boolean;
            ledgerPreserved: boolean;
          };
          done(null, { deleted, ledgerPreserved });
        } else {
          const { record, replayed, auditValid, issuedKey } = (await response.json()) as Result;
          done(null, { record: toWire(record), replayed, auditValid, issuedKey });
        }
      } catch {
        done(errorFor(503));
      }
    };

  const watchGrant: handleServerStreamingCall<Input, object> = async (call) => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    call.once('cancelled', stop);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await forward('watch', call.request, call.metadata, controller.signal);
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        call.emit('error', errorFor(response.status));
        return;
      }
      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let cursor = call.request.afterVersion ?? 0;
      let pending = '';
      while (!call.cancelled) {
        const chunk = await reader.read();
        if (chunk.done) {
          if ((pending + decoder.decode()).trim()) {
            throw new Error('Incomplete grant transition');
          }
          break;
        }
        pending += decoder.decode(chunk.value, { stream: true });
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop() ?? '';
        if (pending.length > 8192) {
          throw new Error('Oversized grant transition');
        }
        for (const frame of frames) {
          if (call.cancelled) {
            return;
          }
          const event = readGrantTransition(frame, call.request.id ?? '', cursor);
          if (!event) {
            continue;
          }
          cursor = event.version;
          if (!call.write(event)) {
            await once(call, 'drain', { signal: controller.signal });
          }
        }
      }
      if (!call.cancelled) {
        call.end();
      }
    } catch {
      if (!call.cancelled) {
        call.emit('error', errorFor(503));
      }
    } finally {
      call.off('cancelled', stop);
      stop();
      await reader?.cancel().catch(() => undefined);
    }
  };
  return {
    listGrants: unary('list'),
    createGrant: unary('create'),
    getGrant: unary('get'),
    updateGrant: unary('update'),
    deleteGrant: unary('delete'),
    watchGrant,
  };
}
