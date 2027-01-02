import { SDK_SCHEMA_SHA256, SDK_VERSION } from '../../../../../core/prod-batch-4/f16_contract';

const fieldClass = 'block w-full rounded-md border border-border bg-background p-2 text-foreground text-sm';
type Props = { source: string; onChange: (source: string) => void };

export const SdkGrantFields = ({ source, onChange }: Props) => {
  const value = JSON.parse(source) as {
    grantName: string;
    sdkLanguage: string;
    rateLimitPerMin: number | null;
    expiresInDays?: number | null;
  };
  const edit = (change: Partial<typeof value>) => onChange(JSON.stringify({ ...value, ...change }));
  return (
    <fieldset className="grid gap-3 text-sm sm:grid-cols-2">
      <legend className="mb-2 font-semibold">Contract discovery · v{SDK_VERSION}</legend>
      <label>
        Grant name
        <input
          className={fieldClass}
          required
          maxLength={128}
          value={value.grantName}
          onChange={(e) => edit({ grantName: e.target.value })}
        />
      </label>
      <label>
        Client language
        <select
          className={fieldClass}
          value={value.sdkLanguage}
          onChange={(e) => edit({ sdkLanguage: e.target.value })}
        >
          <option value="typescript">TypeScript</option>
          <option value="python">Python</option>
          <option value="go">Go</option>
          <option value="java">Java</option>
        </select>
      </label>
      <label>
        Requests per minute
        <input
          className={fieldClass}
          type="number"
          required
          min={10}
          max={10000}
          value={value.rateLimitPerMin ?? ''}
          onChange={(e) => edit({ rateLimitPerMin: e.target.value ? e.target.valueAsNumber : null })}
        />
      </label>
      <label>
        Expires in days
        <input
          className={fieldClass}
          type="number"
          required
          min={1}
          max={365}
          value={value.expiresInDays === undefined ? 90 : (value.expiresInDays ?? '')}
          onChange={(e) => edit({ expiresInDays: e.target.value ? e.target.valueAsNumber : null })}
        />
      </label>
      <p className="text-muted-foreground sm:col-span-2">
        This key can only read its own contract (<code>contract:read</code>). Save it immediately after creation.
      </p>
      <details className="sm:col-span-2">
        <summary>OpenAPI SHA-256</summary>
        <code className="break-all text-xs">{SDK_SCHEMA_SHA256}</code>
      </details>
    </fieldset>
  );
};

export const SdkGrantAction = ({ source, onChange }: Props) => (
  <label>
    Grant action
    <select
      className={fieldClass}
      value={JSON.parse(source).status}
      onChange={(e) => onChange(JSON.stringify({ status: e.target.value }))}
    >
      <option value="ROTATING">Rotate key and retire the previous key</option>
      <option value="SUSPENDED">Suspend access</option>
      <option value="ACTIVE">Resume access</option>
      <option value="REVOKED">Permanently revoke access</option>
    </select>
  </label>
);
