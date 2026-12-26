import { expect, it } from 'vitest';
import { evaluateAdaptiveSampling, f11CreateSchema } from '../f11_telemetry_slo';

it('drops unselected traces while preserving error counts and SLO breaches', () => {
  const input = {
    serviceName: 'api',
    windowMinutes: 5,
    traces: [200, 500].map((statusCode) => ({
      statusCode,
      latencyMs: 20,
      traceId: 'private@example.org',
      costUsd: 1,
      baselineCostUsd: 2,
    })),
  };
  const result = evaluateAdaptiveSampling(input.traces, {
    headSampleRate: 0,
    latencyThresholdMs: 100,
    costAnomalyMultiplier: 2,
    errorBudgetTargetPct: 99,
  });
  expect(result).toMatchObject({ keptTraces: 1, droppedTraces: 1, errorCount: 1, sloBreached: true });
  expect(result.sampledTraces).toHaveLength(1);
  expect(f11CreateSchema.safeParse({ ...input, serviceName: 'private@example.org' }).success).toBe(false);
});
