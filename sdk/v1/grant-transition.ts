import { z } from 'zod';

const transition = z
  .object({
    feature: z.literal('R33-F16'),
    id: z.string().min(1).max(160),
    version: z.number().int().positive().max(4294967295),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'REVOKED']),
    auditChecksum: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

// Bind the SSE cursor, grant and audit transition before handing a frame to
// a generated client. A comment-only heartbeat never advances the cursor.
export const readGrantTransition = (frame: string, grantId: string, after: number) => {
  if (frame.length > 8192) {
    throw new Error('Oversized grant transition');
  }
  const lines = frame.split(/\r?\n/).filter((line) => line && !line.startsWith(':'));
  if (!lines.length) {
    return null;
  }
  const data = lines.find((line) => line.startsWith('data:'));
  if (!data || lines.length !== 3 || !lines.includes('event: transition') || !lines.includes('id: ' + (after + 1))) {
    throw new Error('Invalid grant event cursor');
  }
  const event = transition.parse(JSON.parse(data.slice(5)));
  if (event.id !== grantId || event.version !== after + 1) {
    throw new Error('Mismatched grant transition');
  }
  return { id: event.id, version: event.version, status: event.status, auditChecksum: event.auditChecksum };
};
