// The hot pause grant and what the control plane reads from a host (hotPause.ts). Against a real
// database (the stop claim's payload, the completion's capacity hold, the end report, the resume
// and the delete): api/sandboxes.hot-pause.int.test.ts.
//
// Run: cd apps/api && bun test ./src/hotPause.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  __setConfigValueForTest, hotPauseSecondsFor, hotPauseStopSecondsFor, patchOrgOverride, validateOrgOverrides,
  HOT_PAUSE_MAX_S, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY,
} from './config';
import { HOT_PAUSE_HOLD_MAX_S, hotPauseFromResult, hotPauseHeld } from './hotPause';
import { lastStartRecord, restoreFieldsFromRecord, startRestoreFromResult } from './startRestore';

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.HOT_PAUSE, undefined);
});

test('off for every org unless the flag is on and the org granted; the flag defaults off', () => {
  expect(REGISTRY[K.HOT_PAUSE]?.default).toBe(false);
  expect(hotPauseSecondsFor('org_a')).toBe(0);
  expect(hotPauseSecondsFor(null)).toBe(0);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { hotPause: 30 }, org_b: { inflight: 5 } });
  // The grant alone, the flag at its default: off.
  expect(hotPauseSecondsFor('org_a')).toBe(0);
  __setConfigValueForTest(K.HOT_PAUSE, true);
  expect(hotPauseSecondsFor('org_a')).toBe(30);
  expect(hotPauseSecondsFor('org_b')).toBe(0);
  __setConfigValueForTest(K.HOT_PAUSE, false);
  expect(hotPauseSecondsFor('org_a')).toBe(0);
});

test('a stored window is read bounded: 0 is off, above the maximum is the maximum', () => {
  expect(HOT_PAUSE_MAX_S).toBe(60);
  __setConfigValueForTest(K.HOT_PAUSE, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { z: { hotPause: 0 }, big: { hotPause: 3600 }, one: { hotPause: 1 } });
  expect(hotPauseSecondsFor('z')).toBe(0);
  expect(hotPauseSecondsFor('big')).toBe(60);
  expect(hotPauseSecondsFor('one')).toBe(1);
  // A tier never grants it.
  __setConfigValueForTest(K.ORG_OVERRIDES, { t: { tier: 'pro' } });
  __setConfigValueForTest('limits.tiers', { pro: { hotPause: 30 } as any });
  expect(hotPauseSecondsFor('t')).toBe(0);
  __setConfigValueForTest('limits.tiers', undefined);
});

test('the grant is an org override: stored as whole seconds, patched from 1 to 60', async () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('hotPause')).toBe(true);
  expect(validateOrgOverrides({ o: { hotPause: 30 } })).toBeNull();
  expect(validateOrgOverrides({ o: { hotPause: 600 } })).toBeNull(); // stored, read as 60
  for (const bad of ['30', true, 1.5, -1, null]) {
    expect(validateOrgOverrides({ o: { hotPause: bad } })).toContain('hotPause');
  }
  for (const v of [0, 61, 2.5, '10']) {
    await expect(patchOrgOverride('org_x', { set: { hotPause: v } }, 'test')).rejects.toThrow('set.hotPause must be a whole number of seconds from 1 to 60');
  }
});

test('only a stop that asked for a hot pause, and whose host made one, is one; never longer than asked', () => {
  const asked = { sandboxId: 'sbx_a', hotPauseSec: 30 };
  expect(hotPauseFromResult({ hotPause: { v: 1, windowS: 30 } }, asked)).toEqual({ windowS: 30 });
  expect(hotPauseFromResult({ hotPause: { v: 1, windowS: 600 } }, asked)).toEqual({ windowS: 30 });
  expect(hotPauseFromResult({ hotPause: { v: 1, windowS: 600 } }, { hotPauseSec: 600 })).toEqual({ windowS: 60 });
  for (const p of [{ sandboxId: 'sbx_a' }, null, undefined, { hotPauseSec: 0 }, { hotPauseSec: '30' }]) {
    expect(hotPauseFromResult({ hotPause: { v: 1, windowS: 30 } }, p)).toBeNull();
  }
  for (const r of [null, undefined, {}, { memorySaved: true }, { hotPause: true }, { hotPause: { windowS: 0 } },
    { hotPause: { windowS: '30' } }, { hotPause: { windowS: 1.5 } }]) {
    expect(hotPauseFromResult(r, asked)).toBeNull();
  }
});

test('a row is held while stopped, until its end is reported or the bound past the window runs out', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const until = new Date(now + 5_000);
  expect(hotPauseHeld({ state: 'stopped', hotPausedUntil: until }, now)).toBe(true);
  expect(HOT_PAUSE_HOLD_MAX_S).toBe(1200);
  expect(hotPauseHeld({ state: 'stopped', hotPausedUntil: until }, now + 5_000 + 300_000)).toBe(true);
  expect(hotPauseHeld({ state: 'stopped', hotPausedUntil: until }, now + 5_000 + HOT_PAUSE_HOLD_MAX_S * 1000 - 1)).toBe(true);
  expect(hotPauseHeld({ state: 'stopped', hotPausedUntil: until }, now + 5_000 + HOT_PAUSE_HOLD_MAX_S * 1000)).toBe(false);
  expect(hotPauseHeld({ state: 'starting', hotPausedUntil: until }, now)).toBe(false);
  expect(hotPauseHeld({ state: 'stopped', hotPausedUntil: null }, now)).toBe(false);
});

test('a hot resume is a memory restore marked hot_resume; no other start says so', () => {
  const hot = startRestoreFromResult({ restore: 'memory', ramRestored: true, hotPause: true });
  expect(hot).toEqual({ restore: 'memory', ramRestored: true, hot: true });
  const rec = lastStartRecord(hot!, 'cmd_s', new Date(2000));
  expect(rec).toMatchObject({ restore: 'memory', ram_restored: true, hot: true, command_id: 'cmd_s' });
  expect(restoreFieldsFromRecord(rec, 1000)).toEqual({ restore: 'memory', ram_restored: true, hot_resume: true });
  const plain = startRestoreFromResult({ restore: 'memory', ramRestored: true });
  expect(plain).toEqual({ restore: 'memory', ramRestored: true });
  expect(restoreFieldsFromRecord(lastStartRecord(plain!, 'cmd_t', new Date(2000)), 1000)).toEqual({ restore: 'memory', ram_restored: true });
  // A disk-only start never claims to be hot, whatever it says.
  expect(startRestoreFromResult({ restore: 'disk_only', hotPause: true })).toEqual({ restore: 'disk_only', ramRestored: false });
});

// Only the public /pause, and a client's own /stop for an org that opted it in (hotPauseStop), ask for a hot
// pause. Every stop the control plane makes on its own (idle and auto-stop, budgets, heals, browser expiry and
// persist, cluster moves, and the stops it sends through /stop in process: a live memory fork's, a schedule's,
// an agent worker's) keeps today's full stop, so a box the user did not pause or stop is never left with its
// memory only in a paused VM.
test('only POST /v1/sandboxes/:id/pause, and /stop through its own opt-in, send the hot pause hint', () => {
  const root = import.meta.dir;
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const f = join(d, n);
      if (statSync(f).isDirectory()) { if (n !== 'node_modules') walk(f); }
      else if (f.endsWith('.ts') && !f.endsWith('.test.ts')) files.push(f);
    }
  };
  walk(root);
  const senders = files.filter((f) => /hints:\s*\{[^}]*hotPauseS/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f));
  expect(senders).toEqual(['api/sandboxes.ts']);
  const src = readFileSync(join(root, 'api/sandboxes.ts'), 'utf8');
  const uses = [...src.matchAll(/hints:\s*\{[^}]*hotPauseS/g)].map((m) => m.index!);
  expect(uses.length).toBe(2);
  // Each use, the route it is in and the window it sends: /pause the grant's, /stop the opt-in's.
  const routeOf = (at: number) => {
    const r = src.lastIndexOf("\n  .post('/:id/", at);
    return src.slice(r + "\n  .post('".length, src.indexOf("'", r + "\n  .post('".length));
  };
  expect(uses.map(routeOf).sort()).toEqual(['/:id/pause', '/:id/stop']);
  for (const at of uses) {
    const r = src.lastIndexOf("\n  .post('/:id/", at);
    const body = src.slice(r, at);
    // /stop: only a client's own request (server.ts marks it), never the control plane's in-process stops.
    expect(body).toContain(routeOf(at) === '/:id/stop'
      ? "const hotPauseS = memory === 'keep' && c.get('clientRequest') === true ? hotPauseStopSecondsFor(sbx.orgId) : 0;"
      : "const hotPauseS = memory === 'keep' ? hotPauseSecondsFor(sbx.orgId) : 0;");
  }
  // The mark is set where a client's request enters, and nowhere else.
  const marks = files.filter((f) => /set\(\s*['"`]clientRequest['"`]/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f));
  expect(marks).toEqual(['server.ts']);
  // ...and never for a request the control plane re-enters the app with under its internal credential.
  expect(readFileSync(join(root, 'server.ts'), 'utf8')).toContain("c.set('clientRequest', internalAuth(c.req.raw) === undefined);");
});

test('/stop pauses in place only for an org with the grant, the flag and its own opt-in', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('hotPauseStop')).toBe(true);
  expect(hotPauseStopSecondsFor('org_a')).toBe(0);
  expect(hotPauseStopSecondsFor(null)).toBe(0);
  // The opt-in without the grant, the grant without the opt-in: off. Both, the flag at its default: off.
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { hotPause: 30, hotPauseStop: true }, org_b: { hotPause: 30 },
    org_c: { hotPauseStop: true } });
  expect(hotPauseStopSecondsFor('org_a')).toBe(0);
  __setConfigValueForTest(K.HOT_PAUSE, true);
  expect(hotPauseStopSecondsFor('org_a')).toBe(30);
  expect(hotPauseStopSecondsFor('org_b')).toBe(0);
  expect(hotPauseStopSecondsFor('org_c')).toBe(0);
  // /pause's window is the grant's either way.
  expect(hotPauseSecondsFor('org_b')).toBe(30);
  __setConfigValueForTest(K.HOT_PAUSE, false);
  expect(hotPauseStopSecondsFor('org_a')).toBe(0);
  // A boolean override: anything else is refused where overrides are validated.
  expect(validateOrgOverrides({ o: { hotPauseStop: true } })).toBeNull();
  expect(validateOrgOverrides({ o: { hotPauseStop: 'true' } })).toContain('hotPauseStop');
});
