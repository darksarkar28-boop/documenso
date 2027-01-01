import { expect, it } from 'vitest';
import { type FieldDeltaRecord, reconcileFieldDeltas } from '../f03_auto_fields';

const edit = (operation: FieldDeltaRecord['operation'], lamportClock: number, x = 0.1): FieldDeltaRecord => ({
  fieldId: 'sig',
  fieldType: 'SIGNATURE',
  recipientRole: 'SIGNER_1',
  page: 1,
  x,
  y: 0.2,
  width: 0.2,
  height: 0.1,
  confidence: 1,
  actorId: 'sender',
  lamportClock,
  operation,
  vectorClock: { sender: lamportClock },
});

it('retains the deletion clock across compaction and permits a genuinely newer edit', () => {
  const deleted = reconcileFieldDeltas([], [edit('UPSERT', 1), edit('DELETE', 3)]);
  if (!deleted.ok) {
    throw new Error(deleted.message);
  }
  const options = {
    existingDeletedFieldIds: deleted.deletedFieldIds,
    existingDeletions: deleted.deletions,
    existingVectorClock: deleted.vectorClock,
    existingMaxLamportClock: deleted.maxLamportClock,
  };
  for (const clock of [2, 3]) {
    expect(reconcileFieldDeltas(deleted.fields, [edit('UPSERT', clock)], options)).toMatchObject({
      ok: true,
      fields: [],
      deletedFieldIds: ['sig'],
      ignoredStaleDeltaCount: 1,
      maxLamportClock: 3,
      snapshotChecksum: deleted.snapshotChecksum,
    });
  }
  expect(reconcileFieldDeltas([], [edit('UPSERT', 4)], options)).toMatchObject({
    fields: [{ fieldId: 'sig', lamportClock: 4 }],
    deletedFieldIds: [],
    deletions: [],
  });
});

it('converges for simultaneous edits by the same actor regardless of network ordering', () => {
  const a = edit('UPSERT', 3, 0.1);
  const b = edit('UPSERT', 3, 0.5);
  const first = reconcileFieldDeltas([], [a, b]);
  const second = reconcileFieldDeltas([], [b, a]);
  if (!first.ok || !second.ok) {
    throw new Error('Valid deltas rejected');
  }
  expect(first.fields).toEqual(second.fields);
  expect(first.snapshotChecksum).toBe(second.snapshotChecksum);
  for (const deltas of [
    [edit('DELETE', 3), a],
    [a, edit('DELETE', 3)],
  ]) {
    expect(reconcileFieldDeltas([], deltas)).toMatchObject({ fields: [], deletedFieldIds: ['sig'] });
  }
});

it('uses the last known clock as a conservative boundary for snapshots without deletion metadata', () => {
  const options = { existingDeletedFieldIds: ['sig'], existingMaxLamportClock: 8 };
  expect(reconcileFieldDeltas([], [edit('UPSERT', 8)], options)).toMatchObject({
    fields: [],
    deletedFieldIds: ['sig'],
  });
  expect(reconcileFieldDeltas([], [edit('UPSERT', 9)], options)).toMatchObject({
    fields: [{ fieldId: 'sig', lamportClock: 9 }],
    deletedFieldIds: [],
  });
});
