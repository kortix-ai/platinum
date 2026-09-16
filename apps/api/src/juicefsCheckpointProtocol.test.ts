import { expect, test } from 'bun:test';
import { validJuicefsCheckpointDrain } from './juicefsCheckpointProtocol';
import { safeJuicefsCompletionResult } from './reconciler';

const lease = 'jfop_checkpoint';
const proof = { protocolVersion: 2, runtimeAbi: 'platinum-juicefs-control-v1',
  clientGeneration: '550e8400-e29b-41d4-a716-446655440000', rootGeneration: 'a'.repeat(64),
  checkpointLeaseId: lease, nonce: 'b'.repeat(64), sealed: true, drained: true };
test('v2 checkpoint requires exact positive private-runtime drain evidence', () => {
  expect(validJuicefsCheckpointDrain(proof, lease)).toBe(true);
  for (const patch of [{ protocolVersion: 1 }, { runtimeAbi: 'upstream' }, { clientGeneration: '' },
    { rootGeneration: '66' }, { checkpointLeaseId: 'other' }, { nonce: '' }, { sealed: false }, { drained: false }]) {
    expect(validJuicefsCheckpointDrain({ ...proof, ...patch }, lease)).toBe(false);
  }
});
test('v2 completion rejects legacy proof and strips non-contract host fields', () => {
  const row = { kind: 'quiesce', commandOp: 'volume.juicefs_checkpoint_quiesce', volume_id: 'vol_x',
    attachment_id: 'att_x', snapshot_id: null, target_volume_id: null,
    expected: { volumeGeneration: 1, attachEpoch: 1, checkpointLeaseId: lease, checkpointProtocolVersion: 2 } };
  const result = { attachmentId: 'att_x', volumeId: 'vol_x', volumeGeneration: 1, attachEpoch: 1, quiesced: true,
    checkpointLeaseId: lease, checkpointProtocolVersion: 2, checkpointDrain: { ...proof, privatePath: '/must-not-return' } };
  expect(safeJuicefsCompletionResult({ ...row, result })?.checkpointDrain).toEqual(proof);
  expect(safeJuicefsCompletionResult({ ...row, result: { ...result, checkpointProtocolVersion: 1 } })).toBeNull();
  expect(safeJuicefsCompletionResult({ ...row, result: { ...result, checkpointDrain: null } })).toBeNull();
});
