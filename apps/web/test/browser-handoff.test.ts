// The full-size view ends only the handoff it started (app/dashboard/browser-view.ts endOwnHandoff):
// POST /handoff/complete ends whichever handoff is active, so after a missed "handoff ended" event,
// Esc or leaving the view must not end the next person's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { endOwnHandoff, ownsHandoff } from '../app/dashboard/browser-view';

const NOW = Date.parse('2026-12-03T23:00:00Z');
const active = (id: string) => ({ id, status: 'active', expires_at: '2026-12-03T23:20:00Z' });
type Call = [string, string, any?];
function fakeApi(o: { complete?: (body: any) => any; browser?: any }) {
  const calls: Call[] = [];
  return {
    calls,
    post: async (path: string, body: object) => {
      calls.push(['POST', path, body]);
      const r = o.complete?.(body);
      if (r instanceof Error) throw r;
      return r ?? { handoff: { status: 'done' } };
    },
    get: async (path: string) => { calls.push(['GET', path]); return o.browser; },
  };
}
const status = (n: number) => Object.assign(new Error(`HTTP ${n}`), { status: n });
const P = '/v1/browsers/brw_X/handoff/complete';

test('an API that takes handoff_id: one call that names ours; 409 means ours already ended and another stays', async () => {
  const api = fakeApi({});
  assert.equal(await endOwnHandoff(api, 'brw_X', 'hnd_MINE', 'done', () => NOW), 'ended');
  assert.deepEqual(api.calls, [['POST', P, { result: 'done', handoff_id: 'hnd_MINE' }]]);
  const later = fakeApi({ complete: () => status(409) });
  assert.equal(await endOwnHandoff(later, 'brw_X', 'hnd_MINE', 'done', () => NOW), 'gone');
  assert.equal(later.calls.length, 1);
});

test('an API without handoff_id (400): read first; complete only when the active handoff is ours', async () => {
  const old = (browser: any) => fakeApi({ complete: (b) => (b.handoff_id ? status(400) : undefined), browser });
  // The next person's is active: left alone.
  const theirs = old({ handoff: active('hnd_NEXT') });
  assert.equal(await endOwnHandoff(theirs, 'brw_X', 'hnd_MINE', 'done', () => NOW), 'theirs');
  assert.deepEqual(theirs.calls.map((c) => c[0]), ['POST', 'GET']);
  // Ours already ended, none active: nothing to end.
  const none = old({ handoff: { ...active('hnd_MINE'), status: 'timeout' } });
  assert.equal(await endOwnHandoff(none, 'brw_X', 'hnd_MINE', 'done', () => NOW), 'gone');
  assert.equal(none.calls.length, 2);
  // Ours is the active one: completed.
  const ours = old({ handoff: active('hnd_MINE') });
  assert.equal(await endOwnHandoff(ours, 'brw_X', 'hnd_MINE', 'done', () => NOW), 'ended');
  assert.deepEqual(ours.calls.at(-1), ['POST', P, { result: 'done' }]);
  // Any other failure is the caller's.
  await assert.rejects(endOwnHandoff(fakeApi({ complete: () => status(503) }), 'brw_X', 'hnd_MINE', 'done', () => NOW));
});

test('ownsHandoff: active, unexpired, and this page\'s own', () => {
  assert.equal(ownsHandoff(active('hnd_A'), 'hnd_A', NOW), true);
  assert.equal(ownsHandoff(active('hnd_B'), 'hnd_A', NOW), false);
  assert.equal(ownsHandoff(active('hnd_A'), null, NOW), false);
  assert.equal(ownsHandoff({ ...active('hnd_A'), status: 'done' }, 'hnd_A', NOW), false);
  assert.equal(ownsHandoff({ ...active('hnd_A'), expires_at: '2026-12-03T22:59:00Z' }, 'hnd_A', NOW), false);
  assert.equal(ownsHandoff(null, 'hnd_A', NOW), false);
});
