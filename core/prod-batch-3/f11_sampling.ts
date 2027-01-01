export const SPAN_CAPACITY = 1000;

type Candidate = { important: boolean; window: { failed: number } };

// Select ordinary spans at 10%, 2% and 1% as the buffer fills. Keep every
// failure or slow request until the buffer contains only priority spans.
export function samplingDivisor(queued: number) {
  return queued >= 900 ? 100 : queued >= 500 ? 50 : 10;
}

export function reserveSpan(queue: Candidate[], candidate: Candidate) {
  if (queue.length < SPAN_CAPACITY) {
    return true;
  }
  const replace = candidate.important ? queue.findIndex((item) => !item.important) : -1;
  if (replace === -1) {
    candidate.window.failed++;
    return false;
  }
  const [evicted] = queue.splice(replace, 1);
  evicted.window.failed++;
  return true;
}
