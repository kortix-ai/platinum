import { describe, expect, test } from 'bun:test';
import { hostReportsWedged, wedgedStartDecision } from './wedgedSandbox';

const ok = { wedged: true, hasRefs: true, refsFresh: true, immutableRefs: true, volumeMounts: 0, gpus: 0 };

describe('wedgedStartDecision', () => {
  test('not wedged: nothing to decide', () => {
    expect(wedgedStartDecision({ ...ok, wedged: false }).action).toBe('none');
  });
  test('wedged with a current, generation-bound stop-snap: relocate', () => {
    expect(wedgedStartDecision(ok).action).toBe('relocate');
  });
  for (const [name, f] of [
    ['disk-only stop', { hasRefs: false }],
    ['stale refs', { refsFresh: false }],
    ['refs not generation-bound', { immutableRefs: false }],
    ['volume mount', { volumeMounts: 1 }],
    ['GPU', { gpus: 1 }],
  ] as const) {
    test(`wedged + ${name}: refuse, never relocate`, () => {
      expect(wedgedStartDecision({ ...ok, ...f }).action).toBe('refuse');
    });
  }
});

describe('hostReportsWedged', () => {
  test('reads metadata.wedgedSandboxes', () => {
    expect(hostReportsWedged({ metadata: { wedgedSandboxes: ['sbx_a', 'sbx_b'] } }, 'sbx_b')).toBe(true);
    expect(hostReportsWedged({ metadata: { wedgedSandboxes: ['sbx_a'] } }, 'sbx_b')).toBe(false);
  });
  test('absent, malformed or no host: not wedged', () => {
    expect(hostReportsWedged({ metadata: {} }, 'sbx_a')).toBe(false);
    expect(hostReportsWedged({ metadata: { wedgedSandboxes: 'sbx_a' } }, 'sbx_a')).toBe(false);
    expect(hostReportsWedged(undefined, 'sbx_a')).toBe(false);
    expect(hostReportsWedged({ metadata: null }, 'sbx_a')).toBe(false);
  });
});

// The heartbeat must CLEAR the list when an agent stops reporting it (rolled back,
// or the VMM finally exited and the list is empty): a stale entry would keep a box
// unstartable on that host forever. Pinned at the source, like hostHealthGate's
// metric deletes.
test('the heartbeat deletes metadata.wedgedSandboxes when the agent sends none', async () => {
  const src = await Bun.file(new URL('./api/hosts.ts', import.meta.url)).text();
  const i = src.indexOf('md.wedgedSandboxes = ');
  expect(i).toBeGreaterThan(-1);
  expect(src.slice(i, i + 200)).toContain('else delete md.wedgedSandboxes;');
  expect(src).toContain('wedgedSandboxes: z.array(z.string().max(64)).max(500).optional().catch(undefined)');
});
