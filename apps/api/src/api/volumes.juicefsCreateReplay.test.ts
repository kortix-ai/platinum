// A JuiceFS create REPLAY answered a different resource than the create.
//
// A create answers the volume — `{id: "vol_…", state, operation_id:
//    "jfop_…"}`. Its replay answered the operation row, whose `id` is the
//    OPERATION id. A client comparing `id` across a retry sees a different
//    resource and concludes its request forked when nothing forked.
//
// Run: `bun test src/api/volumes.juicefsReplay.test.ts`
import { test, expect, describe } from 'bun:test';
import { juicefsCreateReplayBody } from './volumes';

const operation = (over: Record<string, unknown> = {}) => ({
  id: 'jfop_01ABC', kind: 'create', state: 'dispatched', volumeId: 'vol_01XYZ',
  targetVolumeId: null, attachmentId: null, snapshotId: null, error: null,
  manualRequiredAt: null, manualResolution: null,
  createdAt: new Date('2026-09-12T00:00:00Z'), completedAt: null,
  ...over,
}) as any;

const volume = {
  id: 'vol_01XYZ', name: 'shared-data', sizeGb: 4, inodeQuota: 10_000, state: 'pending',
};

describe('a create replay is the create it replays', () => {
  test('the replay carries the VOLUME id, exactly as the first answer did', () => {
    const body = juicefsCreateReplayBody(operation(), volume);
    expect(body.id).toBe('vol_01XYZ');
    expect(body.operation_id).toBe('jfop_01ABC');
    expect(body).toMatchObject({ name: 'shared-data', type: 'shared', driver: 'juicefs', size_gb: 4, inode_quota: 10_000, state: 'pending' });
  });

  test('the operation is still reachable in full', () => {
    const body = juicefsCreateReplayBody(operation(), volume);
    expect(body.operation).toMatchObject({ id: 'jfop_01ABC', kind: 'create', state: 'dispatched' });
  });

  test('a replay found before its volume row still answers the operation identity', () => {
    const body = juicefsCreateReplayBody(operation({ volumeId: 'vol_01XYZ' }), null);
    expect(body.id).toBe('vol_01XYZ');
    expect(body.state).toBe('pending');
  });
});
