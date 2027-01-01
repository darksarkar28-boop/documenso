import type { StudioRecord } from './studio-state';

export const DeliveryStatus = ({ record }: { record: StudioRecord }) => {
  const info = record.payload;
  if (!info) {
    return null;
  }
  const attempts = typeof info.attemptCount === 'number' ? info.attemptCount : 0;
  const limit = typeof info.maxAttempts === 'number' ? info.maxAttempts : 0;
  const replays = typeof info.replayCount === 'number' ? info.replayCount : 0;
  return (
    <div aria-label="Delivery details" role="group" className="mt-1 text-left text-muted-foreground text-xs">
      <p>
        {info.queued === true ? 'Subscribed delivery' : 'Local only'} · {attempts}/{limit} attempts · {replays} replays
      </p>
      {typeof info.lastHttpStatus === 'number' && <p>Last HTTP response {info.lastHttpStatus}</p>}
      {record.status === 'ENQUEUED' && typeof info.nextAttemptAt === 'number' && info.nextAttemptAt > Date.now() && (
        <p>Retry after {new Date(info.nextAttemptAt).toLocaleString()}</p>
      )}
      {record.status === 'DEAD_LETTERED' && (
        <p>Check the receiver before replaying. The original event ID is reused.</p>
      )}
    </div>
  );
};
