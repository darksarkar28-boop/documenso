import { useCallback, useEffect, useState } from 'react';
import {
  BATCH_12_FEATURES,
  type Batch12FeatureId,
  type Batch12FeatureMetadata,
  type Batch12HttpMethod,
  type Batch12Record,
  type Batch12RequestOptions,
  type Batch12UiState,
  buildBatch12RequestInit,
  DEGRADED_BANNER_CLASS,
  type EditingTarget,
  ERROR_BANNER_CLASS,
  extractMessageFromBody,
  generateIdempotencyKey,
  isRecordObject,
  LOADING_BOX_CLASS,
  type MutationFeedback,
  type ParseBatch12ResponseInput,
  PRIMARY_BUTTON_CLASS,
  parseBatch12UiState,
  ROW_DELETE_BUTTON_CLASS,
  ROW_UPDATE_BUTTON_CLASS,
  readResponseJsonSafe,
  SECONDARY_BUTTON_CLASS,
  truncateChecksum,
} from './batch-12-state';

export {
  BATCH_12_FEATURES,
  type Batch12FeatureId,
  type Batch12FeatureMetadata,
  type Batch12HttpMethod,
  type Batch12Record,
  type Batch12RequestOptions,
  type Batch12UiState,
  buildBatch12RequestInit,
  type ParseBatch12ResponseInput,
  parseBatch12UiState,
};

export function Batch12ProductionConsole() {
  const [selectedFeatureId, setSelectedFeatureId] = useState<Batch12FeatureId>('R33-F56');
  const [useAliasPath, setUseAliasPath] = useState<boolean>(false);
  const [apiKey, setApiKey] = useState<string>('');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateIdempotencyKey('R33-F56'));
  const [createPayloadText, setCreatePayloadText] = useState<string>(() =>
    JSON.stringify(BATCH_12_FEATURES[0].defaultCreatePayload, null, 2),
  );
  const [uiState, setUiState] = useState<Batch12UiState>(() => parseBatch12UiState({ isLoading: true }));
  const [mutationBusy, setMutationBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<MutationFeedback | null>(null);
  const [editingTarget, setEditingTarget] = useState<EditingTarget | null>(null);

  const activeFeature = BATCH_12_FEATURES.find((feature) => feature.id === selectedFeatureId) ?? BATCH_12_FEATURES[0];
  const activeEndpoint = useAliasPath ? activeFeature.aliasPath : activeFeature.apiPath;

  const fetchRecords = useCallback(async () => {
    setUiState(parseBatch12UiState({ isLoading: true }));
    try {
      const response = await fetch(
        activeEndpoint,
        buildBatch12RequestInit({
          method: 'GET',
          apiKey,
        }),
      );
      const body = await readResponseJsonSafe(response);
      setUiState(
        parseBatch12UiState({
          httpStatus: response.status,
          body,
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Network error while fetching records.';
      setUiState(parseBatch12UiState({ networkError: message }));
    }
  }, [activeEndpoint, apiKey]);

  useEffect(() => {
    void fetchRecords();
  }, [fetchRecords]);

  const handleSelectFeature = (feature: Batch12FeatureMetadata) => {
    setSelectedFeatureId(feature.id);
    setCreatePayloadText(JSON.stringify(feature.defaultCreatePayload, null, 2));
    setIdempotencyKey(generateIdempotencyKey(feature.id));
    setEditingTarget(null);
    setFeedback(null);
  };

  const handleCreateRecord = async () => {
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(createPayloadText) as unknown;
    } catch {
      setFeedback({
        tone: 'error',
        message: 'Create payload must be valid JSON before submitting.',
      });
      return;
    }

    setMutationBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        activeEndpoint,
        buildBatch12RequestInit({
          method: 'POST',
          apiKey,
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

  const handleStartEdit = (record: Batch12Record) => {
    setEditingTarget({
      id: record.id,
      expectedVersion: record.version,
      patchText: JSON.stringify(activeFeature.defaultUpdatePatch, null, 2),
    });
    setFeedback(null);
  };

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

    setMutationBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        `${activeEndpoint}/${encodeURIComponent(editingTarget.id)}`,
        buildBatch12RequestInit({
          method: 'PATCH',
          apiKey,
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

  const handleSoftDelete = async (record: Batch12Record) => {
    setMutationBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        `${activeEndpoint}/${encodeURIComponent(record.id)}`,
        buildBatch12RequestInit({
          method: 'DELETE',
          apiKey,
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
            <p className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
              Documenso Production Studio · Batch 12
            </p>
            <h1 className="font-semibold text-2xl text-foreground tracking-tight">
              R33-F56 to R33-F60 Operations Console
            </h1>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-muted-foreground text-xs">
              <input
                type="checkbox"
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
          <div className="flex flex-1 flex-col gap-1">
            <label htmlFor="batch12-api-key" className="font-medium text-muted-foreground text-xs">
              Optional API Key (sent as <code>x-api-key</code> alongside session cookie credentials)
            </label>
            <input
              id="batch12-api-key"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="Leave blank to authenticate with session cookies"
              autoComplete="off"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-foreground text-sm"
            />
          </div>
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

      <nav aria-label="Batch 12 features" className="flex flex-wrap gap-2">
        {BATCH_12_FEATURES.map((feature) => {
          const isSelected = feature.id === activeFeature.id;
          return (
            <button
              key={feature.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => handleSelectFeature(feature)}
              className={`rounded-md border px-3 py-2 text-left text-sm transition-colors ${
                isSelected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              }`}
            >
              <span className="font-mono font-semibold text-xs">{feature.id}</span>
              <span className="ml-2 font-medium">{feature.name}</span>
            </button>
          );
        })}
      </nav>

      <div className="rounded-lg border border-border bg-card p-4">
        <div className="flex flex-col gap-1">
          <h2 className="font-semibold text-foreground text-lg">
            {activeFeature.id}: {activeFeature.name}
          </h2>
          <p className="text-muted-foreground text-sm">{activeFeature.summary}</p>
        </div>
      </div>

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

        <textarea
          aria-label="Create JSON payload"
          rows={6}
          value={createPayloadText}
          onChange={(event) => setCreatePayloadText(event.target.value)}
          className="w-full rounded-md border border-border bg-background p-3 font-mono text-foreground text-xs"
        />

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
      </div>

      {editingTarget !== null && (
        <div className="rounded-lg border border-primary/40 bg-card p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-base text-foreground">Update Record (PATCH /{editingTarget.id})</h3>
            <span className="rounded bg-muted px-2 py-1 font-mono text-foreground text-xs">
              expectedVersion: {editingTarget.expectedVersion}
            </span>
          </div>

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
              disabled={mutationBusy}
              className={PRIMARY_BUTTON_CLASS}
            >
              {mutationBusy ? 'Updating...' : 'Apply Patch'}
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
                    <td className="px-3 py-2 font-mono text-foreground text-xs">{record.id}</td>
                    <td className="px-3 py-2 font-mono text-foreground text-xs">v{record.version}</td>
                    <td className="px-3 py-2">
                      <span className="inline-flex rounded-full bg-muted px-2 py-0.5 font-medium text-foreground text-xs">
                        {record.status}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground text-xs" title={record.auditChecksum}>
                      {truncateChecksum(record.auditChecksum)}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleStartEdit(record)}
                          disabled={mutationBusy}
                          className={ROW_UPDATE_BUTTON_CLASS}
                        >
                          Update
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
}
