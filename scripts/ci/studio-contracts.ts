import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../../core/prod-batch-1/shared_primitives';
import { f15SchemaFieldSchema } from '../../core/prod-batch-3/f15_ci_quality_suite';

const publishedDocument = z.object({
  openapi: z.string().min(1),
  components: z.record(z.unknown()),
  security: z.array(z.unknown()),
  paths: z.record(z.record(z.unknown())),
});

// Fingerprint the complete wire contract, including request parameters, referenced
// schemas and API security. Descriptions and examples are kept for conservative
// drift reporting. Hosts and release metadata vary between deployments.
export const studioContracts = (document: unknown) => {
  const { openapi, components, security, paths } = publishedDocument.parse(JSON.parse(JSON.stringify(document)));
  return Object.keys(paths)
    .sort()
    .flatMap((path) => {
      const { parameters = [], ...methods } = paths[path];
      return Object.keys(methods)
        .sort()
        .map((verb) => {
          const operation = methods[verb];
          if (!operation || typeof operation !== 'object' || !('responses' in operation)) {
            throw new Error(`Missing OpenAPI responses for ${verb} ${path}`);
          }
          const responseHash = createHash('sha256')
            .update(canonicalJson({ openapi, components, security, parameters, operation }))
            .digest('hex');
          return f15SchemaFieldSchema.parse({ method: verb.toUpperCase(), path, responseHash });
        });
    });
};
