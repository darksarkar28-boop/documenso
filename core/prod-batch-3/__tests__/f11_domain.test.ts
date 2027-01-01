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

it('preserves every tail signal once and applies head sampling only to the ordinary trace', () => {
  const input = f11CreateSchema.parse({
    serviceName: 'api',
    windowMinutes: 5,
    headSampleRate: 1,
    latencyThresholdMs: 100,
    costAnomalyMultiplier: 2,
    traces: [
      { traceId: 'slow', statusCode: 500, latencyMs: 100, costUsd: 4, baselineCostUsd: 2 },
      { traceId: 'ordinary', statusCode: 200, latencyMs: 99, costUsd: 1, baselineCostUsd: 2 },
    ],
  });
  const result = evaluateAdaptiveSampling(input.traces, input);
  expect(result).toMatchObject({
    keptTraces: 2,
    highLatencyCount: 1,
    costAnomalyCount: 1,
    headSampledCount: 1,
    totalCostUsd: 5,
  });
  expect(result.sampledTraces.map((trace) => trace.reasons)).toEqual([
    ['ERROR_TRACE', 'HIGH_LATENCY', 'COST_ANOMALY'],
    ['HEAD_SAMPLED'],
  ]);
  const tail = evaluateAdaptiveSampling(input.traces, { ...input, headSampleRate: 0 });
  expect(tail.sampledTraces.map((trace) => trace.traceId)).toEqual(['slow']);
  expect(tail.errorCount).toBe(result.errorCount);
});
