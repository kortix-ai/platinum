import { expect, test } from 'bun:test';
import type { Page } from 'playwright-core';
import { CdpInput } from '../src/input.ts';
import { dragPath, rng } from '../src/human.ts';

// A fake page whose every CDP mouse call takes 6 ms, like a round trip to a remote browser.
const slowPage = () => {
  const mouse = { move: () => new Promise<void>((r) => setTimeout(r, 6)), down: async () => {}, up: async () => {} };
  return { mouse } as unknown as Page;
};

test('a CDP drag keeps the planned duration despite per-call latency', async () => {
  const seed = 11;
  const planned = dragPath({ x: 0, y: 0 }, 150, rng(seed)).reduce((a, s) => a + s.dt, 0);
  // same seed: the drag CdpInput plans is this one shifted by one rng draw, so about the same length
  const p = new CdpInput(slowPage(), { seed, start: { x: 0, y: 0 } });
  const t0 = performance.now();
  await p.drag(150);
  const took = performance.now() - t0 - 90; // minus the minimum pre-drag hold
  // the old loop (move, then sleep dt) added ~6 ms per step: about 40% on this path
  expect(took).toBeLessThan(planned * 1.15 + 120);
});
