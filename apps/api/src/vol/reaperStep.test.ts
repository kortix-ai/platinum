import { describe, expect, test } from 'bun:test';
import { runReaperStep } from './gc';

describe('runReaperStep', () => {
  test('a step that never settles is left behind and skipped until it ends', async () => {
    let release!: () => void;
    const hung = new Promise<void>((r) => { release = r; });
    let runs = 0;
    const t0 = Date.now();
    await runReaperStep('t-hung', () => { runs++; return hung; }, 50);
    expect(Date.now() - t0).toBeLessThan(1000);
    // Still running: a later pass does not start it again.
    await runReaperStep('t-hung', async () => { runs++; }, 50);
    expect(runs).toBe(1);
    release();
    await new Promise((r) => setTimeout(r, 10));
    await runReaperStep('t-hung', async () => { runs++; }, 50);
    expect(runs).toBe(2);
  });

  test('a failing step is logged and the pass goes on', async () => {
    await runReaperStep('t-fail', async () => { throw new Error('boom'); }, 50);
    let ran = false;
    await runReaperStep('t-fail', async () => { ran = true; }, 50);
    expect(ran).toBe(true);
  });
});
