import { describe, expect, test } from 'bun:test';
import { waitFor } from '../src/commands/sandbox';
import { wake, waitRunning } from '../src/commands/box/api';

// One fake API: GET answers the next state from `states` (the last one sticks),
// POSTs are recorded.
function fakeCtx(states: string[]) {
  const posts: string[] = [];
  const ctx = {
    client: {
      get: async () => ({ id: 'sbx_1', name: 'box-main', state: states.length > 1 ? states.shift() : states[0] }),
      post: async (path: string) => { posts.push(path); states.splice(0, states.length, 'running'); return { id: 'sbx_1', state: 'starting' }; },
    },
  } as any;
  return { ctx, posts };
}
const box = (state: string) => ({ id: 'sbx_1', name: 'main', sandboxName: 'box-main', state, cpu: 2, ramMb: 4096, diskGb: 20 } as any);

describe('pt sandbox wait', () => {
  const noSleep = async () => {};

  test('--state paused waits for the stopped the API reports', async () => {
    const { ctx } = fakeCtx(['stopping', 'stopped']);
    const sb = await waitFor(ctx, 'sbx_1', 'paused', 60_000, noSleep);
    expect(sb.state).toBe('stopped');
  });

  test('waiting for running on a settled stopped box fails at once, like the SDK', async () => {
    const { ctx } = fakeCtx(['stopped']);
    const t0 = Date.now();
    await expect(waitFor(ctx, 'sbx_1', 'running', 60_000, noSleep, { failFastSettled: true })).rejects.toThrow(/is stopped, not starting/);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  test('lost and failed-provision are terminal', async () => {
    for (const s of ['lost', 'failed-provision', 'failed-start', 'deleted']) {
      const { ctx } = fakeCtx([s]);
      await expect(waitFor(ctx, 'sbx_1', 'running', 60_000, noSleep)).rejects.toThrow(new RegExp(s));
    }
  });
});

describe('pt box wake', () => {
  test('a lost or never-provisioned box fails at once, without a start', async () => {
    for (const s of ['lost', 'failed-provision']) {
      const { ctx, posts } = fakeCtx([s]);
      await expect(wake(ctx, box(s))).rejects.toThrow(new RegExp(`is ${s}`));
      await expect(waitRunning(ctx, 'sbx_1', 60_000)).rejects.toThrow(new RegExp(`is ${s}`));
      expect(posts).toEqual([]);
    }
  });

  test('an archiving box is waited out, then started (it never runs by itself)', async () => {
    const { ctx, posts } = fakeCtx(['archived']);
    const b = await wake(ctx, box('archiving'));
    expect(b.state).toBe('running');
    expect(posts).toEqual(['/v1/sandboxes/sbx_1/start']);
  });

  test('a stopping box settles stopped, then is started', async () => {
    const { ctx, posts } = fakeCtx(['stopping', 'stopped']);
    const b = await wake(ctx, box('stopping'));
    expect(b.state).toBe('running');
    expect(posts).toEqual(['/v1/sandboxes/sbx_1/start']);
  }, 10_000);
});
