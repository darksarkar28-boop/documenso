import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Preserve the digest of the frozen discovery contract used by previously issued keys.
export function buildGrantApi() {
  const bytes = readFileSync(new URL('./openapi.json', import.meta.url));
  const spec = JSON.parse(bytes.toString('utf8'));
  const base = '/api/v2/documenso/sdk-api-grants';
  const id = base + '/{id}';
  const text = { type: 'string' };
  const integer = { type: 'integer', minimum: 1 };
  const scopes = { type: 'array', minItems: 1, maxItems: 1, items: { type: 'string', enum: ['contract:read'] } };
  const object = (properties, required = []) => ({ type: 'object', properties, required });
  const ref = (name) => ({ $ref: '#/components/schemas/' + name });
  const status = { type: 'string', enum: ['ACTIVE', 'ROTATING', 'SUSPENDED', 'REVOKED'] };
  spec.info.title = 'Documenso SDK grant management and discovery';
  spec.info.description = 'Manage grants using a Studio principal. Discovery uses the issued key.';
  spec.components.securitySchemes.studioBearer = { type: 'http', scheme: 'bearer' };
  const record = object(
    {
      id: text,
      tenant_id: text,
      status,
      version: integer,
      payload_json: { type: 'object', additionalProperties: true },
    },
    ['id', 'version', 'status'],
  );
  const result = object(
    {
      feature: text,
      record: ref('GrantRecord'),
      latencyMs: { type: 'number' },
      issuedKey: { type: 'string', description: 'Only returned at initial issuance or rotation.' },
      event: { type: 'object', additionalProperties: true },
      replayed: { type: 'boolean' },
      auditValid: { type: 'boolean' },
    },
    ['feature', 'record'],
  );
  Object.assign((spec.components.schemas ??= {}), {
    GrantRecord: record,
    GrantResult: result,
    GrantList: object(
      { items: { type: 'array', items: ref('GrantRecord') }, feature: text, latencyMs: { type: 'number' } },
      ['items'],
    ),
    GrantDeletion: object(
      {
        deleted: { type: 'boolean' },
        ledgerPreserved: { type: 'boolean' },
        feature: text,
        latencyMs: { type: 'number' },
      },
      ['deleted', 'ledgerPreserved'],
    ),
    GrantCreate: object(
      {
        grantName: { ...text, minLength: 1, maxLength: 128 },
        sdkLanguage: { ...text, enum: ['typescript', 'python', 'go', 'java'] },
        apiVersion: { ...text, enum: ['1.0.0'] },
        scopes,
        rateLimitPerMin: { ...integer, minimum: 10, maximum: 10000, default: 600 },
        expiresInDays: { ...integer, maximum: 365, default: 90 },
        openApiSchemaSha256: { ...text, enum: [createHash('sha256').update(bytes).digest('hex')] },
      },
      ['grantName', 'sdkLanguage', 'scopes'],
    ),
    GrantUpdate: object({ expectedVersion: integer, status, scopes, note: { ...text, maxLength: 512 } }, [
      'expectedVersion',
      'status',
    ]),
    GrantError: object({ error: text, code: text, message: text }),
  });
  const header = (name, schema = text) => ({ name, in: 'header', required: true, schema });
  const json = (schema) => ({ 'application/json': { schema } });
  function operation(operationId, response, { item = false, body, params = [], stream = false } = {}) {
    const parameters = [header('x-tenant-id'), ...params];
    if (item) {
      parameters.push({ name: 'id', in: 'path', required: true, schema: text });
    }
    const success = {
      description: 'Success',
      content: stream ? { 'text/event-stream': { schema: text } } : json(ref(response)),
    };
    const responses = {
      200: success,
      default: { description: 'Denied, invalid, stale, throttled or unavailable', content: json(ref('GrantError')) },
    };
    if (body === 'GrantCreate') {
      responses['201'] = success;
    }
    return {
      operationId,
      tags: ['Grants'],
      security: [{ studioBearer: [] }],
      parameters,
      responses,
      ...(body ? { requestBody: { required: true, content: json(ref(body)) } } : {}),
    };
  }
  const params = [header('If-Match', { ...text, description: 'Quoted current record version' })];
  spec.paths[base] = {
    get: operation('listGrants', 'GrantList', { params: [{ name: 'limit', in: 'query', schema: integer }] }),
    post: operation('createGrant', 'GrantResult', {
      body: 'GrantCreate',
      params: [header('Idempotency-Key', { ...text, minLength: 8, maxLength: 256, pattern: '^[!-~]{8,256}$' })],
    }),
  };
  spec.paths[id] = {
    get: operation('getGrant', 'GrantResult', { item: true }),
    patch: operation('updateGrant', 'GrantResult', { item: true, body: 'GrantUpdate', params }),
    delete: operation('deleteGrant', 'GrantDeletion', { item: true, params }),
  };
  spec.paths[id + '/events'] = {
    get: operation('watchGrant', null, {
      item: true,
      stream: true,
      params: [
        {
          name: 'Last-Event-ID',
          in: 'header',
          required: false,
          schema: { type: 'string', pattern: '^(0|[1-9][0-9]{0,15})$' },
        },
      ],
    }),
  };
  return spec;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const spec = buildGrantApi();
  if (Object.values(spec.paths).flatMap(Object.values).length !== 7) {
    throw new Error('Unexpected grant operation count');
  }
  if (process.argv[2]) {
    writeFileSync(process.argv[2], JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' });
  }
}
