import { useEffect, useState } from 'react';
import { isRecordObject, SECONDARY_BUTTON_CLASS } from './studio-state';

type Props = { endpoint: string; id: string; tenantId: string; feature: string; onClose: () => void };

export const StudioProgress = ({ endpoint, id, tenantId, feature, onClose }: Props) => {
  const [message, setMessage] = useState('Connecting…');
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let version = 0;
    setFailed(false);
    setMessage('Connecting…');

    // Use fetch to supply the organisation for administrators with multiple memberships.
    // A credential or tenant in a URL can be retained in proxy logs.
    const listen = async () => {
      try {
        const response = await fetch(`${endpoint}/${encodeURIComponent(id)}/events`, {
          credentials: 'same-origin',
          mode: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'text/event-stream', 'X-Tenant-Id': tenantId, 'Last-Event-ID': String(version) },
          signal,
        });
        if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
          await response.body?.cancel();
          throw new Error(
            response.status === 404
              ? 'The record is no longer available.'
              : `Unable to watch this record (HTTP ${response.status}). Refresh and check your access.`,
          );
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffered = '';
        try {
          while (!signal.aborted) {
            const part = await reader.read();
            if (part.done || signal.aborted) {
              break;
            }
            buffered = (buffered + part.value).replaceAll('\r\n', '\n');
            let boundary = buffered.indexOf('\n\n');
            while (boundary >= 0) {
              const lines = buffered.slice(0, boundary).split('\n');
              buffered = buffered.slice(boundary + 2);
              boundary = buffered.indexOf('\n\n');
              if (!lines.includes('event: transition')) {
                continue;
              }
              const payload: unknown = JSON.parse(
                lines
                  .filter((line) => line.startsWith('data:'))
                  .map((line) => line.slice(5))
                  .join('\n'),
              );
              if (
                !isRecordObject(payload) ||
                payload.id !== id ||
                payload.feature !== feature ||
                payload.version !== version + 1 ||
                !lines.includes(`id: ${version + 1}`) ||
                typeof payload.status !== 'string'
              ) {
                throw new Error('Unexpected progress data. Refresh the record.');
              }
              version++;
              setMessage(`Version ${version} · ${payload.status}`);
            }
            if (buffered.length > 8192) {
              throw new Error('Progress event exceeds the size limit.');
            }
          }
        } finally {
          await reader.cancel();
        }
        if (!signal.aborted) {
          timer = setTimeout(() => void listen(), 1000);
        }
      } catch (error) {
        if (!signal.aborted) {
          setMessage(error instanceof Error ? error.message : 'The connection was interrupted.');
          setFailed(true);
        }
      }
    };
    void listen();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [endpoint, id, tenantId, feature, retry]);

  return (
    <aside aria-label="Live progress" className="flex flex-wrap items-center gap-3 rounded-lg border p-4">
      <span className="break-all font-mono text-xs">{id}</span>
      <span className="flex-1 text-sm" role="status">
        {message}
      </span>
      {failed && (
        <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => setRetry((count) => count + 1)}>
          Reconnect
        </button>
      )}
      <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={onClose}>
        Stop watching
      </button>
    </aside>
  );
};
