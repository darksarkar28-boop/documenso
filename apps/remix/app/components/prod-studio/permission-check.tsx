import { useEffect, useRef, useState } from 'react';
import { buildStudioRequestInit, isRecordObject, SECONDARY_BUTTON_CLASS } from './studio-state';

const reasons: Record<string, string> = {
  UNBOUND_SUBJECT: 'This policy is not bound to the signed-in user.',
  UNBOUND_RESOURCE: 'This resource is outside your verified scope.',
  PROVIDER_UNAVAILABLE: 'The permissions service is unavailable.',
  STALE: 'The policy changed. Refresh before checking again.',
  INACTIVE: 'The policy is inactive or its history could not be verified.',
  INVALID_PROOF: 'The stored proof could not be verified.',
  PERMISSIONSHIP_NO_PERMISSION: 'The relationship does not grant this permission.',
  PERMISSIONSHIP_CONDITIONAL_PERMISSION: 'Required conditions remain unverified.',
};

export const PermissionCheck = ({ endpoint, tenantId, id }: { endpoint: string; tenantId: string; id: string }) => {
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [decision, setDecision] = useState<{ message: string; revision?: string } | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const check = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setDecision(null);
    setPending(true);
    try {
      const response = await fetch(`${endpoint}/${encodeURIComponent(id)}/check`, {
        ...buildStudioRequestInit({ method: 'GET', tenantId }),
        cache: 'no-store',
        signal: controller.signal,
        redirect: 'error',
      });
      const result: unknown = await response.json();
      if (controller.signal.aborted) {
        return;
      }
      if (!isRecordObject(result) || typeof result.reason !== 'string') {
        throw new Error('Invalid decision');
      }
      if (
        response.status === 200 &&
        result.allowed === true &&
        result.reason === 'PERMISSIONSHIP_HAS_PERMISSION' &&
        typeof result.checkedAt === 'string' &&
        result.checkedAt.length > 0
      ) {
        setDecision({ message: 'Allowed at the checked revision.', revision: result.checkedAt });
      } else {
        const reason = Object.hasOwn(reasons, result.reason)
          ? reasons[result.reason]
          : 'The server could not confirm permission.';
        setDecision({ message: `Denied. ${reason}` });
      }
    } catch {
      if (!controller.signal.aborted) {
        setDecision({ message: 'Denied. No verified response.' });
      }
    } finally {
      if (!controller.signal.aborted) {
        setPending(false);
      }
    }
  };
  return (
    <div className="flex max-w-72 flex-col gap-2 whitespace-normal text-left">
      <button type="button" disabled={pending} className={SECONDARY_BUTTON_CLASS} onClick={() => void check()}>
        {pending ? 'Checking…' : 'Check my access'}
      </button>
      {decision && (
        <div role="status" aria-label="Permission decision" className="text-sm">
          {decision.message}
          {decision.revision && (
            <details>
              <summary>SpiceDB revision</summary>
              <code className="break-all text-xs">{decision.revision}</code>
            </details>
          )}
          <p className="text-muted-foreground text-xs">This check grants no access by itself.</p>
        </div>
      )}
    </div>
  );
};
