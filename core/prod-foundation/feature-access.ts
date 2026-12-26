import type { ProdAuthGuard } from './prod_auth_guard';

type Environment = Record<string, string | undefined>;

const listed = (values: string | undefined, id: string) =>
  Boolean(id && values?.split(',').some((entry) => entry.trim() === id));

export const isFeatureEnabled = (env: Environment, feature: string, tenant: string) =>
  listed(env.DOCUMENSO_PROD_FEATURES, feature) &&
  listed(env[`DOCUMENSO_PROD_TENANTS_${feature.replace('-', '_')}`], tenant);

// Studio records include tenant-wide operational data. A team API key must not
// inherit the organisation owner's elevated role for these management endpoints.
export const tenantFeatureGuard = (guard: ProdAuthGuard, feature: string, env: Environment): ProdAuthGuard => ({
  authenticate: async (headers, options) => {
    const result = await guard.authenticate(headers, { ...options, requiredRole: 'admin' });
    if (!result.ok) {
      return result;
    }
    if (result.principal.authMethod === 'api_key' || !isFeatureEnabled(env, feature, result.principal.tenantId)) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_ROLE',
        headers: result.headers,
        message: 'This feature requires an enabled organisation and an administrator session.',
      };
    }
    return result;
  },
});
