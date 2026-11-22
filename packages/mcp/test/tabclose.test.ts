// browser_tab_close waits until Chromium no longer lists the tab it closed (browserTools.ts untilTargetGone).
// Target.closeTarget answers first: CI 2026-11-20, tests / mcp on main 00373491a, two closed tabs were still
// in the next browser_tab_list (3 tabs where 1 was left).
import { describe, expect, it } from 'bun:test';
import { untilTargetGone } from '../src/browserTools.js';

const tabs = (...ids: string[]) => ids.map((targetId) => ({ targetId }));

describe('untilTargetGone', () => {
  it('a tab already gone answers at once, without waiting', async () => {
    let lists = 0, slept = 0;
    const gone = await untilTargetGone(async () => { lists++; return tabs('A'); }, 'B', 2_000, async () => { slept++; });
    expect([gone, lists, slept]).toEqual([true, 1, 0]);
  });

  it('a tab still listed right after the close is waited out', async () => {
    const reads = [tabs('A', 'B'), tabs('A', 'B'), tabs('A')];
    let slept = 0;
    const gone = await untilTargetGone(async () => reads.shift()!, 'B', 2_000, async () => { slept++; });
    expect([gone, slept, reads.length]).toEqual([true, 2, 0]);
  });

  it('a tab that never leaves is given up on at the deadline, and reported', async () => {
    let lists = 0;
    const t0 = Date.now();
    const gone = await untilTargetGone(async () => { lists++; return tabs('A', 'B'); }, 'B', 80);
    expect(gone).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
    expect(lists).toBeGreaterThan(1);
  });
});
