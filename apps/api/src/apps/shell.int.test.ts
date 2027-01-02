// A shell in an app (apps/shell.ts), through a real socket on the real server (test/appShellProbe.ts).
import { beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest } from '../test/integration';

let said = new Map<string, any>(), tail = '';
beforeAll(async () => {
  if (!DB_READY) return;
  const p = Bun.spawn({ cmd: [process.execPath, `${import.meta.dir}/../test/appShellProbe.ts`], env: { ...process.env, PT_SECRETS_KEY: process.env.PT_SECRETS_KEY || '0'.repeat(64) }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  tail = err.slice(-1500);
  said = new Map(out.split('\n').filter((l) => l.startsWith('PROBE ')).map((l) => { const { label, v } = JSON.parse(l.slice(6)); return [label, v]; }));
}, 300_000);
const of = (label: string) => { if (!said.has(label)) throw new Error(`no ${label}; the end of the child's stderr:\n${tail}`); return said.get(label); };

dbTest('it says which VM and release it is in before anything else, carries bytes both ways, and ends with the shell', () => {
  const { vm, deployment } = of('ids'), opened = { type: 'opened', vm, other_vms: 0, deployment, release: 12 }, r = of('exits');
  // A shell that ended by itself is no news: nothing is said about it.
  expect([r.first, r.notices, r.bytes, r.code]).toEqual(['notice', [opened], '$ <ls\n>', 1000]);
  expect(of('tunnel')).toBe(true);
  expect(of('named')).toEqual([opened]);
  expect(of('audit')).toEqual([{ vm, release: 12 }, { vm, release: 12 }]);
});

dbTest('who may run a command in the app gets one, and nobody else', () => {
  const no = (status: number, code: string, state: string | null = null) => ({ status, code, state });
  expect(of('refused')).toEqual({
    reads: no(403, 'insufficient_scope'), theirs: no(404, 'not_found'), nobody: no(401, 'unauthorized'), otherVm: no(404, 'vm_not_found'), byQuery: no(400, 'bad_request'),
    noUpgrade: no(426, 'upgrade_required'), person: no(426, 'upgrade_required'), preview: no(403, 'forbidden'), beside: no(403, 'forbidden'), besideOld: no(403, 'forbidden'),
    bound: no(403, 'insufficient_scope'), boundNamed: no(403, 'insufficient_scope'),
    besideJunk: no(403, 'forbidden'), besideKey: no(426, 'upgrade_required'),
  });
  expect(of('notRunning')).toEqual({ stopped: no(409, 'not_running', 'stopped'), asleep: no(409, 'not_running', 'sleeping'),
    // A plain GET, for a client whose WebSocket gives no reason.
    asked: no(409, 'not_running', 'sleeping') });
  expect(of('refusedOpenedNothing')).toBe(true);
});

dbTest('it ends when its release is replaced, and says so', () => {
  const r = of('replaced');
  expect([r.notices.at(-1), r.code]).toEqual([{ type: 'ended', reason: 'replaced', release: 13 }, 1000]);
  expect(r.ms).toBeLessThan(8_000);
  // Also when its VM went first.
  expect([of('cutOff').notices.at(-1), of('cutOff').ms < 3_000]).toEqual([{ type: 'ended', reason: 'replaced', release: 13 }, true]);
});

dbTest('and when its app sleeps, is stopped or deleted, or goes on in another VM; not else', () => {
  expect(of('ends')).toEqual({
    sleeps: { type: 'ended', reason: 'sleeping' }, stops: { type: 'ended', reason: 'stopped' }, goes: { type: 'ended', reason: 'deleted' }, moves: { type: 'ended', reason: 'vm_replaced' },
  });
  expect([of('stays').code, of('stays').notices.length]).toEqual([-2, 1]);
});

dbTest('and when whoever opened it may not any more', () => {
  const ended = ['opened', { type: 'ended', reason: 'access' }, true];
  expect(of('access')).toEqual(Object.fromEntries(['revoked', 'expired', 'left', 'keyOfWhoLeft', 'signedOut', 'sessionOver', 'keyOfBanned'].map((k) => [k, ended])));
  // While all holds, once its token is over, in another organization, with the client switched off, signed out.
  expect(of('oauth')).toEqual([true, false, false, false, false]);
  // However its path is written.
  const no = { status: 403, code: 'organization_suspended', state: null };
  expect(of('suspended')).toEqual([ended, no, no]);
  // Its organization has Apps no more, or nobody has.
  expect(of('withoutApps')).toEqual([ended, { status: 404, code: 'not_found', state: null }, ended]);
  expect(of('noAnswer')).toEqual(['opened']);
});

dbTest('and by itself: unused, open for too long, or with nobody to say that it may go on', () => {
  const HOUR = 3_600_000, stays = [null, -2];
  expect(of('limits')).toEqual([{ idleMs: HOUR, wholeMs: 12 * HOUR, uncheckedMs: 120_000 }, ['idle', 1000],
    // What is typed keeps it, and so does what is shown; neither for ever.
    stays, stays, ['too_long', 1000]]);
  expect(of('unchecked')).toEqual([['opened', 'unchecked', 'closed'], ['unchecked', 1000]]);
});

dbTest('its end is on record as well, once, with the reason, how long it was open and who had opened it', () => {
  // By the shell itself, by the client, and by us.
  expect(of('ended')).toEqual([[true, 12, 'closed', false, true, true], [true, 12, 'closed', true, true, true], [true, 12, 'stopped', true, true, true]]);
});

dbTest('a guest that has gone closes it once, and without a reason when the database does not give one in time', () => {
  expect(of('noReason')).toEqual([1, 1000, true]);
  // The guest went while a look was on its way.
  expect(of('atOnce')).toEqual([true, ['opened', 'ended', 'closed']]);
});

dbTest('what was refused at the last step is not on record as a shell', () => {
  // One place more than the VM has, and a handshake that is none.
  expect(of('onRecord')).toEqual([32, 429, 400, 0, 1]);
});
