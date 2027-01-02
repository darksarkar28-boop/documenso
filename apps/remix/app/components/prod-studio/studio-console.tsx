import { formatPath } from '@documenso/lib/constants/app';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BenchmarkForm, LatencyReports } from './benchmark-panel';
import { DeliveryStatus } from './delivery-status';
import type { StudioFeature } from './features';
import { PermissionCheck } from './permission-check';
import { SdkGrantAction, SdkGrantFields } from './sdk-grant-fields';
import { ServiceHealth } from './service-health';
import { StorageSummary } from './storage-summary';
import { StudioProgress } from './studio-progress';
import {
  buildStudioRequestInit,
  DEGRADED_BANNER_CLASS,
  type EditingTarget,
  ERROR_BANNER_CLASS,
  extractMessageFromBody,
  generateIdempotencyKey,
  isRecordObject,
  LOADING_BOX_CLASS,
  type MutationFeedback,
  PRIMARY_BUTTON_CLASS,
  parseStudioUiState,
  ROW_DELETE_BUTTON_CLASS,
  ROW_UPDATE_BUTTON_CLASS,
  readResponseJsonSafe,
  SECONDARY_BUTTON_CLASS,
  type StudioRecord,
  type StudioUiState,
  truncateChecksum,
} from './studio-state';

export const StudioConsole = ({ activeFeature, tenantId }: { activeFeature: StudioFeature; tenantId: string }) => {
  const [watching, setWatching] = useState<string | null>(null);
  const [issued, setIssued] = useState('');
  useEffect(() => {
    if (!issued) {
      return;
    }
    const timer = setTimeout(() => setIssued(''), 60000);
    return () => clearTimeout(timer);
  }, [issued]);

  const showCredential = (body: unknown) => {
    if (isRecordObject(body)) {
      const value = body.issuedKey ?? body.embeddedToken;
      if (typeof value === 'string') {
        setIssued(value);
      }
    }
  };

  const request = useRef<AbortController | null>(null);
  const [useAliasPath, setUseAliasPath] = useState<boolean>(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateIdempotencyKey(activeFeature.id));
  const [createPayloadText, setCreatePayloadText] = useState<string>(() =>
    JSON.stringify(
      typeof activeFeature.defaultCreatePayload === 'function'
        ? activeFeature.defaultCreatePayload(tenantId)
        : activeFeature.defaultCreatePayload,
      null,
      2,
    ),
  );
  const [uiState, setUiState] = useState<StudioUiState>(() => parseStudioUiState({ isLoading: true }));
  const [mutationBusy, setMutationBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<MutationFeedback | null>(null);
  const [editingTarget, setEditingTarget] = useState<(EditingTarget & { replay?: boolean }) | null>(null);

  const activeEndpoint = formatPath(useAliasPath ? activeFeature.aliasPath : activeFeature.apiPath);

  const fetchRecords = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setUiState(parseStudioUiState({ isLoading: true }));
    try {
      const response = await fetch(activeEndpoint, {
        signal: controller.signal,
        ...buildStudioRequestInit({
          method: 'GET',
          tenantId,
        }),
      });
      const body = await readResponseJsonSafe(response);
      if (controller.signal.aborted) {
        return;
      }
      setUiState(
        parseStudioUiState({
          httpStatus: response.status,
          body,
        }),
      );
    } catch (error) {
      if (controller.signal.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : 'Network error while fetching records.';
      setUiState(parseStudioUiState({ networkError: message }));
    }
  }, [activeEndpoint, tenantId]);

  useEffect(() => {
    void fetchRecords();
    return () => request.current?.abort();
  }, [fetchRecords]);

  const handleCreateRecord = async (source = createPayloadText) => {
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(source) as unknown;
    } catch {
      setFeedback({
        tone: 'error',
        message: 'Create payload must be valid JSON before submitting.',
      });
      return;
    }

    setIssued('');
    setMutationBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        activeEndpoint,
        buildStudioRequestInit({
          method: 'POST',
          tenantId,
          idempotencyKey,
          body: parsedPayload,
        }),
      );
      const body = await readResponseJsonSafe(response);

      if (response.status === 503) {
        const message = extractMessageFromBody(body) ?? 'Circuit breaker open (HTTP 503) during create.';
        setFeedback({ tone: 'degraded', message });
        return;
      }

      if (!response.ok) {
        const message = extractMessageFromBody(body) ?? `Create failed with HTTP ${response.status}.`;
        setFeedback({ tone: 'error', message });
        return;
      }

      showCredential(body);
      setFeedback({
        tone: 'success',
        message: `Created record via ${activeEndpoint} (Idempotency-Key: ${idempotencyKey}).`,
      });
      setIdempotencyKey(generateIdempotencyKey(activeFeature.id));
      await fetchRecords();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error while creating record.';
      setFeedback({ tone: 'error', message });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleStartEdit = (record: StudioRecord) => {
    setEditingTarget({
      replay: activeFeature.id === 'R33-F13' && record.status === 'DEAD_LETTERED',
      id: record.id,
      expectedVersion: record.version,
      patchText: JSON.stringify(
        activeFeature.id === 'R33-F13' && record.status === 'DEAD_LETTERED'
          ? { status: 'ENQUEUED', note: '' }
          : activeFeature.defaultUpdatePatch,
        null,
        2,
      ),
    });
    setFeedback(null);
  };

  const replaying = editingTarget?.replay;

  const handleSubmitUpdate = async () => {
    if (editingTarget === null) {
      return;
    }

    let parsedPatch: unknown;
    try {
      parsedPatch = JSON.parse(editingTarget.patchText) as unknown;
    } catch {
      setFeedback({
        tone: 'error',
        message: 'Update patch must be valid JSON before submitting.',
      });
      return;
    }

    if (!isRecordObject(parsedPatch)) {
      setFeedback({
        tone: 'error',
        message: 'Update patch must be a JSON object.',
      });
      return;
    }

    setIssued('');
    setMutationBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        `${activeEndpoint}/${encodeURIComponent(editingTarget.id)}`,
        buildStudioRequestInit({
          method: 'PATCH',
          tenantId,
          body: {
            ...parsedPatch,
            expectedVersion: editingTarget.expectedVersion,
          },
        }),
      );
      const body = await readResponseJsonSafe(response);

      if (response.status === 503) {
        const message = extractMessageFromBody(body) ?? 'Circuit breaker open (HTTP 503) during update.';
        setFeedback({ tone: 'degraded', message });
        return;
      }

      if (!response.ok) {
        const message = extractMessageFromBody(body) ?? `Update failed with HTTP ${response.status}.`;
        setFeedback({ tone: 'error', message });
        return;
      }

      showCredential(body);
      setFeedback({
        tone: 'success',
        message: `Updated ${editingTarget.id} (expectedVersion ${editingTarget.expectedVersion}).`,
      });
      setEditingTarget(null);
      await fetchRecords();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error while updating record.';
      setFeedback({ tone: 'error', message });
    } finally {
      setMutationBusy(false);
    }
  };

  const handleSoftDelete = async (record: StudioRecord) => {
    setIssued('');
    setMutationBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        `${activeEndpoint}/${encodeURIComponent(record.id)}`,
        buildStudioRequestInit({
          method: 'DELETE',
          expectedVersion: record.version,
          tenantId,
        }),
      );
      const body = await readResponseJsonSafe(response);

      if (response.status === 503) {
        const message = extractMessageFromBody(body) ?? 'Circuit breaker open (HTTP 503) during soft-delete.';
        setFeedback({ tone: 'degraded', message });
        return;
      }

      if (!response.ok) {
        const message = extractMessageFromBody(body) ?? `Soft-delete failed with HTTP ${response.status}.`;
        setFeedback({ tone: 'error', message });
        return;
      }

      setFeedback({
        tone: 'success',
        message: `Soft-deleted record ${record.id}.`,
      });
      if (watching === record.id) {
        setWatching(null);
      }
      if (editingTarget !== null && editingTarget.id === record.id) {
        setEditingTarget(null);
      }
      await fetchRecords();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error while deleting record.';
      setFeedback({ tone: 'error', message });
    } finally {
      setMutationBusy(false);
    }
  };

  return (
    <section className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6">
      <header className="flex flex-col gap-2 border-border border-b pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">{activeFeature.id}</p>
            <h2 className="font-semibold text-2xl text-foreground tracking-tight">{activeFeature.name}</h2>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-muted-foreground text-xs">
              <input
                type="checkbox"
                disabled={mutationBusy}
                checked={useAliasPath}
                onChange={(event) => setUseAliasPath(event.target.checked)}
                className="h-4 w-4 rounded border-border"
              />
              Use roadmap alias path
            </label>
            <button
              type="button"
              onClick={() => void fetchRecords()}
              disabled={uiState.kind === 'loading' || mutationBusy}
              className={SECONDARY_BUTTON_CLASS}
            >
              Refresh
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2 pt-2 sm:flex-row sm:items-end">
          <p className="flex-1 text-muted-foreground text-sm">Using your organisation administrator session.</p>
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-muted-foreground text-xs">
            <div>
              Active endpoint: <code className="font-mono text-foreground">{activeEndpoint}</code>
            </div>
            <div>
              Alias: <code className="font-mono text-foreground">{activeFeature.aliasPath}</code>
            </div>
          </div>
        </div>
      </header>
      {watching && (
        <StudioProgress
          id={watching}
          endpoint={activeEndpoint}
          tenantId={tenantId}
          feature={activeFeature.id}
          onClose={() => setWatching(null)}
        />
      )}
      {issued && (
        <div className="flex flex-col gap-2 rounded-md border p-4">
          <label htmlFor="issued-credential">
            Save this credential now. It will disappear in one minute and cannot be retrieved again.
          </label>
          <input
            id="issued-credential"
            type="password"
            readOnly
            autoComplete="off"
            value={issued}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="flex gap-2">
            <button
              type="button"
              className={SECONDARY_BUTTON_CLASS}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(issued);
                  setIssued('');
                } catch {
                  setFeedback({ tone: 'error', message: 'Select the credential and copy it manually.' });
                }
              }}
            >
              Copy and hide
            </button>
            <button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => setIssued('')}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      <div className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold text-foreground text-lg">
            {activeFeature.id}: {activeFeature.name}
          </h2>
          <p className="text-muted-foreground text-sm">{activeFeature.summary}</p>
        </div>
      </div>

      {activeFeature.id === 'R33-F11' && (
        <ServiceHealth key={JSON.stringify([activeEndpoint, tenantId])} endpoint={activeEndpoint} tenantId={tenantId} />
      )}

      {activeFeature.id === 'R33-F17' && uiState.kind === 'success' && <StorageSummary records={uiState.records} />}
      {activeFeature.id === 'R33-F21' && uiState.kind === 'success' && <LatencyReports records={uiState.records} />}
      {feedback !== null && (
        <div
          role="alert"
          data-feedback-tone={feedback.tone}
          className={`rounded-md border px-4 py-3 text-sm ${
            feedback.tone === 'success'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200'
              : feedback.tone === 'degraded'
                ? 'border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-200'
                : 'border-destructive/50 bg-destructive/10 text-destructive'
          }`}
        >
          {feedback.message}
        </div>
      )}

      <div className="rounded-lg border border-border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-base text-foreground">Create Record (POST)</h3>
          <div className="flex items-center gap-2 text-muted-foreground text-xs">
            <span>
              Idempotency-Key: <code className="font-mono text-foreground">{idempotencyKey}</code>
            </span>
            <button
              type="button"
              onClick={() => setIdempotencyKey(generateIdempotencyKey(activeFeature.id))}
              className="rounded border border-border px-2 py-1 text-foreground text-xs hover:bg-muted"
            >
              Regenerate
            </button>
          </div>
        </div>

        {activeFeature.id === 'R33-F21' ? (
          <BenchmarkForm busy={mutationBusy} submit={handleCreateRecord} />
        ) : (
          <>
            {activeFeature.id === 'R33-F16' ? (
              <SdkGrantFields source={createPayloadText} onChange={setCreatePayloadText} />
            ) : (
              <textarea
                aria-label="Create JSON payload"
                rows={6}
                value={createPayloadText}
                onChange={(event) => setCreatePayloadText(event.target.value)}
                className="w-full rounded-md border border-border bg-background p-3 font-mono text-foreground text-xs"
              />
            )}

            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => void handleCreateRecord()}
                disabled={mutationBusy}
                className={PRIMARY_BUTTON_CLASS}
              >
                {mutationBusy ? 'Submitting...' : `Create ${activeFeature.id} Record`}
              </button>
            </div>
          </>
        )}
      </div>

      {editingTarget !== null && (
        <div className="rounded-lg border border-primary/40 bg-card p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-base text-foreground">Update Record (PATCH /{editingTarget.id})</h3>
            <span className="rounded bg-muted px-2 py-1 font-mono text-foreground text-xs">
              expectedVersion: {editingTarget.expectedVersion}
            </span>
          </div>

          {activeFeature.id === 'R33-F21' ? (
            <label className="flex flex-col gap-2 text-sm">
              Benchmark status
              <select
                className="rounded-md border bg-background p-2"
                value={JSON.parse(editingTarget.patchText).status}
                onChange={(event) =>
                  setEditingTarget({ ...editingTarget, patchText: JSON.stringify({ status: event.target.value }) })
                }
              >
                <option value="SLA_MISSED">SLA missed</option>
                <option value="WARMING">Warming</option>
                <option value="PURGED">Purge</option>
              </select>
              Purge clears this report's cached payload. External CDN objects are unaffected.
            </label>
          ) : activeFeature.id === 'R33-F16' ? (
            <SdkGrantAction
              source={editingTarget.patchText}
              onChange={(patchText) => setEditingTarget({ ...editingTarget, patchText })}
            />
          ) : replaying ? (
            <label className="block">
              Reason for replay
              <textarea
                className="block w-full rounded border p-2"
                required
                maxLength={512}
                value={JSON.parse(editingTarget.patchText).note}
                onChange={(e) =>
                  setEditingTarget({
                    ...editingTarget,
                    patchText: JSON.stringify({ status: 'ENQUEUED', note: e.target.value }),
                  })
                }
              />
            </label>
          ) : (
            <textarea
              aria-label="Update JSON patch"
              rows={5}
              value={editingTarget.patchText}
              onChange={(event) =>
                setEditingTarget({
                  ...editingTarget,
                  patchText: event.target.value,
                })
              }
              className="w-full rounded-md border border-border bg-background p-3 font-mono text-foreground text-xs"
            />
          )}

          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingTarget(null)}
              disabled={mutationBusy}
              className={SECONDARY_BUTTON_CLASS}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleSubmitUpdate()}
              disabled={mutationBusy || Boolean(replaying && !JSON.parse(editingTarget.patchText).note.trim())}
              className={PRIMARY_BUTTON_CLASS}
            >
              {mutationBusy ? 'Updating...' : replaying ? 'Replay event' : 'Apply Patch'}
            </button>
          </div>
        </div>
      )}

      <div className="rounded-lg border border-border bg-card p-4" data-ui-state={uiState.kind}>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-semibold text-base text-foreground">Records</h3>
          <span className="text-muted-foreground text-xs">{uiState.message}</span>
        </div>

        {uiState.kind === 'loading' && (
          <div role="status" className={LOADING_BOX_CLASS}>
            Loading {activeFeature.id} records from {activeEndpoint}...
          </div>
        )}

        {uiState.kind === 'degraded' && (
          <div role="alert" className={DEGRADED_BANNER_CLASS}>
            <div className="font-semibold">Service Degraded — Circuit Open (HTTP {uiState.statusCode})</div>
            <p>{uiState.message}</p>
            {uiState.retryAfterSeconds !== undefined && (
              <p className="text-xs">Suggested retry window: {uiState.retryAfterSeconds}s.</p>
            )}
            <div>
              <button
                type="button"
                onClick={() => void fetchRecords()}
                className="rounded border border-amber-600/40 px-3 py-1 font-medium text-xs hover:bg-amber-500/20"
              >
                Retry Request
              </button>
            </div>
          </div>
        )}

        {uiState.kind === 'error' && (
          <div role="alert" className={ERROR_BANNER_CLASS}>
            <div className="font-semibold">
              Failed to Load Records
              {uiState.statusCode !== undefined ? ` (HTTP ${uiState.statusCode})` : ''}
            </div>
            <p>{uiState.message}</p>
            <div>
              <button
                type="button"
                onClick={() => void fetchRecords()}
                className="rounded border border-destructive/40 px-3 py-1 font-medium text-xs hover:bg-destructive/20"
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {uiState.kind === 'empty' && (
          <div className="rounded-md border border-border border-dashed py-10 text-center text-muted-foreground text-sm">
            {uiState.message}
          </div>
        )}

        {uiState.kind === 'success' && (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-border border-b text-muted-foreground text-xs uppercase tracking-wide">
                  <th className="px-3 py-2">ID</th>
                  <th className="px-3 py-2">Version</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Audit Checksum</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {uiState.records.map((record) => (
                  <tr key={record.id} className="border-border/60 border-b last:border-b-0">
                    <td className="px-3 py-2 font-mono text-foreground text-xs">
                      {record.id}
                      {activeFeature.id === 'R33-F06' && Array.isArray(record.payload?.evaluatedFields) && (
                        <details className="mt-2 max-w-80 whitespace-normal">
                          <summary>Calculated values</summary>
                          <ul>
                            {record.payload.evaluatedFields.filter(isRecordObject).map((field) => (
                              <li key={String(field.key)}>
                                {String(field.key)} ·{' '}
                                {field.visible === true && typeof field.value === 'number' ? field.value : 'Hidden'}
                              </li>
                            ))}
                          </ul>
                          {record.payload.appliedToDraft === true ? (
                            <p>Applied to the draft</p>
                          ) : (
                            record.status === 'EVALUATED' && (
                              <>
                                <p>
                                  Match each visible key to one empty read-only number field by external ID. Applying
                                  writes the values to the draft and locks this plan.
                                </p>
                                <button
                                  type="button"
                                  className={SECONDARY_BUTTON_CLASS}
                                  disabled={mutationBusy}
                                  onClick={() =>
                                    setEditingTarget({
                                      id: record.id,
                                      expectedVersion: record.version,
                                      patchText: JSON.stringify({ status: 'LOCKED', applyToDraft: true }, null, 2),
                                    })
                                  }
                                >
                                  Review draft update
                                </button>
                              </>
                            )
                          )}
                        </details>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-foreground text-xs">v{record.version}</td>
                    <td className="px-3 py-2">
                      <span className="inline-flex rounded-full bg-muted px-2 py-0.5 font-medium text-foreground text-xs">
                        {record.status}
                      </span>
                      {activeFeature.id === 'R33-F13' && <DeliveryStatus record={record} />}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground text-xs" title={record.auditChecksum}>
                      {truncateChecksum(record.auditChecksum)}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-2">
                        {activeFeature.id === 'R33-F09' && (
                          <PermissionCheck
                            key={JSON.stringify([tenantId, activeEndpoint, record.id, record.version])}
                            endpoint={activeEndpoint}
                            tenantId={tenantId}
                            id={record.id}
                          />
                        )}
                        <button
                          type="button"
                          className={ROW_UPDATE_BUTTON_CLASS}
                          onClick={() => setWatching(record.id)}
                          disabled={watching === record.id}
                        >
                          Watch progress
                        </button>
                        <button
                          type="button"
                          onClick={() => handleStartEdit(record)}
                          disabled={mutationBusy}
                          className={ROW_UPDATE_BUTTON_CLASS}
                        >
                          {activeFeature.id === 'R33-F13' && record.status === 'DEAD_LETTERED'
                            ? 'Review replay'
                            : 'Update'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSoftDelete(record)}
                          disabled={mutationBusy}
                          className={ROW_DELETE_BUTTON_CLASS}
                        >
                          Soft Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
};
