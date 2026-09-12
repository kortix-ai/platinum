// 202 means "accepted, still being processed". Every JuiceFS lifecycle replay
// answered `succeeded ? 200 : 202`, so replaying a request whose operation had
// already FAILED — or been cancelled — answered 202 Accepted with
// `state: "failed"` buried in the body. A client that retries on a transport
// error, gets a 2xx, and moves on then believes its delete, attach or detach is
// in flight when nothing is in flight and nothing ever will be.
//
// A bulk teardown left volumes behind with no evidence on the row that a delete
// had ever been attempted; the only way the gap was found was by counting rows
// afterwards.
//
// Run: `bun test src/api/volumes.juicefsReplayStatus.test.ts`
import { test, expect, describe } from 'bun:test';
import { juicefsReplayStatus } from './volumes';

const operation = (over: Record<string, unknown> = {}) => ({
  id: 'jfop_01ABC', kind: 'delete', state: 'dispatched', volumeId: 'vol_01XYZ',
  manualRequiredAt: null,
  ...over,
}) as any;

describe('a settled operation is not reported as accepted', () => {
  test('still running is 202', () => {
    expect(juicefsReplayStatus(operation({ state: 'pending' }))).toBe(202);
    expect(juicefsReplayStatus(operation({ state: 'dispatched' }))).toBe(202);
    expect(juicefsReplayStatus(operation({ state: 'uncertain' }))).toBe(202);
  });

  test('a FAILED replay is not 202 Accepted', () => {
    expect(juicefsReplayStatus(operation({ state: 'failed' }))).toBe(200);
    expect(juicefsReplayStatus(operation({ state: 'cancelled' }))).toBe(200);
  });

  test('succeeded is 200, as it always was', () => {
    expect(juicefsReplayStatus(operation({ state: 'succeeded' }))).toBe(200);
  });

  test('an operation awaiting manual recovery is settled for polling purposes', () => {
    expect(juicefsReplayStatus(operation({ state: 'uncertain', manualRequiredAt: new Date() }))).toBe(200);
  });
});
