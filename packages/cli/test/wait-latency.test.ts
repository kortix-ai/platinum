import { describe, expect, test } from 'bun:test';
import { createWaitQuery, nextWaitPoll, waitFor, WAIT_POLL_MAX_MS, WAIT_POLL_START_MS } from '../src/commands/sandbox';

// A create or resume lands in ~0.2-0.6 s. A fixed 1.5 s poll answered every wait
// ~0.75 s late on average (prod 2026-10-31: running at +0.49 s, seen at +1.83 s).
describe('waiting for a sandbox state', () => {
  test('waitFor looks at once, then quickly, and backs off to the old 1.5 s', async () => {
    const states = ['creating', 'creating', 'creating', 'running'];
    const slept: number[] = [];
    const ctx = { client: { get: async () => ({ id: 'sbx_1', state: states.shift() }) } } as any;
    const sb = await waitFor(ctx, 'sbx_1', 'running', 60_000, async (ms) => { slept.push(ms); });
    expect(sb.state).toBe('running');
    expect(slept).toEqual([150, 240, 384]);
    let ms = WAIT_POLL_START_MS;
    for (let i = 0; i < 20; i++) ms = nextWaitPoll(ms);
    expect(ms).toBe(WAIT_POLL_MAX_MS);
  });

  test('waitFor returns on the first look when the state is already there', async () => {
    const slept: number[] = [];
    const ctx = { client: { get: async () => ({ id: 'sbx_1', state: 'running' }) } } as any;
    await waitFor(ctx, 'sbx_1', 'running', 60_000, async (ms) => { slept.push(ms); });
    expect(slept).toEqual([]);
  });

  test('create asks the server to wait for running, within the CLI timeout and the server cap', () => {
    expect(createWaitQuery({})).toEqual({ wait_for_state: 'running', wait_timeout_ms: 120_000 });
    expect(createWaitQuery({ timeout: '30' })).toEqual({ wait_for_state: 'running', wait_timeout_ms: 30_000 });
    expect(createWaitQuery({ timeout: '900' })).toEqual({ wait_for_state: 'running', wait_timeout_ms: 180_000 });
    expect(createWaitQuery({ 'no-wait': true })).toBeUndefined();
  });
});
