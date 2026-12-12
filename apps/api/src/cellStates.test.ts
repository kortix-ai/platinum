import { test, expect } from 'bun:test';
import { CellStateBody } from './cellStates';

// A string value in a cell's summary is what that cell's celld said about itself
// (deployment.version). 2026-11-18 review: one over 200 characters failed the
// whole host's report, so every cell on that host went stale, every tick.
test("one cell's overlong self-description is cut, not a refusal of its host's whole report", () => {
  const body = {
    cells: [
      { id: 'sbx_noisy', ok: true, state: { version: 'v'.repeat(5000), owned: 3, pressured: false } },
      { id: 'sbx_quiet', ok: true, state: { version: 'abc123', owned: 1 } },
    ],
  };
  const parsed = CellStateBody.safeParse(body);
  expect(parsed.success).toBe(true);
  expect((parsed.data!.cells[0].state!.version as string).length).toBe(200);
  expect(parsed.data!.cells[1].state).toEqual({ version: 'abc123', owned: 1 });
  // The keys are the host's own: still bounded.
  expect(CellStateBody.safeParse({ cells: [{ id: 'x', ok: true, state: { ['k'.repeat(41)]: 1 } }] }).success).toBe(false);
});
