// Stream slots for large exec replies (execReplyBudget.ts): taken when a large
// reply starts, at once or never. Past an org's bound (8 here) or the
// process's (12 here) a reply is refused there and then, saying the command
// ran; nothing waits, and every slot comes back.
import { beforeEach, expect, test } from 'bun:test';

process.env.PT_EXEC_LARGE_STREAMS_MAX = '12';
process.env.PT_EXEC_LARGE_STREAMS_PER_ORG = '8';
const b = await import('./execReplyBudget');

beforeEach(() => b.__resetExecReplyBudgetForTest());

/** Take a slot, or the refusal. */
const tryTake = (org: string) => { try { return b.takeLargeStream(org); } catch (e) { return e as InstanceType<typeof b.ExecOutputBusy>; } };

test('30 large replies of one org starting at once: exactly 8 get a slot, 22 are refused at once, saying the command ran', () => {
  const got = Array.from({ length: 30 }, () => tryTake('A'));
  const held = got.filter((g): g is () => void => typeof g === 'function');
  const refused = got.filter((g) => g instanceof b.ExecOutputBusy) as InstanceType<typeof b.ExecOutputBusy>[];
  expect([held.length, refused.length]).toEqual([8, 22]);
  expect(refused[0]).toMatchObject({ code: 'exec_output_busy', scope: 'org', limit: 8 });
  expect(refused[0].message).toBe('the command ran, but this org already has 8 large replies (over 16 MiB) in flight; '
    + 'its output was not kept. Sending the call again runs the command again.');
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 8, peakActive: 8, started: 8, refusedOrg: 22, refused: 22 });
  // A freed slot is the org's again at once.
  held[0]();
  held[0](); // idempotent
  const again = tryTake('A');
  expect(typeof again).toBe('function');
  for (const r of [...held, again as () => void]) r();
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, orgs: 0 });
});

test('two orgs each get their own 8; past the process bound (12) any org is refused with that scope', () => {
  const a = Array.from({ length: 8 }, () => b.takeLargeStream('A'));
  const bs = Array.from({ length: 4 }, () => b.takeLargeStream('B'));
  expect(b.execReplyOrgStreams('A')).toBe(8);
  expect(b.execReplyOrgStreams('B')).toBe(4);
  const past = tryTake('B');
  expect(past).toBeInstanceOf(b.ExecOutputBusy);
  expect(past).toMatchObject({ scope: 'control_plane', limit: 12 });
  expect((past as Error).message).toContain('this control plane already has 12 large replies');
  expect(tryTake('A')).toMatchObject({ scope: 'org', limit: 8 });
  a[0]();
  const bMore = tryTake('B'); // A's freed slot: B is under its own 8
  expect(typeof bMore).toBe('function');
  expect(b.execReplyOrgStreams('B')).toBe(5);
  for (const r of [...a, ...bs, bMore as () => void]) r();
  expect(b.execReplyBudgetStats()).toMatchObject({ activeStreams: 0, orgs: 0, peakActive: 12, refusedOrg: 1, refusedProcess: 1 });
});

test('the refusal reads the same wherever it is decided', () => {
  expect(b.execOutputBusy('host', 24).message).toBe('the command ran, but the sandbox\'s host already has 24 large replies (over 16 MiB) '
    + 'in flight; its output was not kept. Sending the call again runs the command again.');
  expect(b.execOutputBusy('restarting', null).message).toContain('this control plane is restarting; its output was not kept');
});
