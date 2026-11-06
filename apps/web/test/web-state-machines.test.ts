// The web app's implicit state machines, pinned where they disagreed with the
// API or with each other (the 2026-11 state-machine audit, part G1):
// one sandbox-state map for every console, one start-vs-resume decision, the
// CLI login handoff, the Apps tab's deploy poll, and a few source contracts in
// the @ts-nocheck dashboard files that cannot be imported under node:test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isSettledState, startVerb, stateBadgeClass } from '../lib/sandbox-state';
import { clearHandoff, HANDOFF_STORAGE_KEY, loadHandoff, meOutcome, revokeKey, saveHandoff } from '../app/cli-auth/handoff';
import { deployPollMs, deployStalled, FAST_POLL_MS, STALLED_POLL_MS, STALL_MS } from '../app/dashboard/app-deploy-poll';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

// ── sandbox state ───────────────────────────────────────────────────────────

test('every sandbox state the API writes gets its colour from the one shared map', () => {
  assert.equal(stateBadgeClass('restoring'), 'b-stop');
  assert.equal(stateBadgeClass('migrating'), 'b-stop');
  assert.equal(stateBadgeClass('archiving'), 'b-stop');
  assert.equal(stateBadgeClass('failed-provision'), 'b-err');
  // The admin console keeps only its own (host/job) vocabulary and falls back to it.
  const admin = read('../app/admin/admin-app.tsx');
  assert.ok(admin.includes("const stateColour = (state) => ADMIN_STATE_COLOUR[state] || stateBadgeClass(state);"));
  const own = admin.slice(admin.indexOf('const ADMIN_STATE_COLOUR = {'), admin.indexOf('const stateColour ='));
  for (const s of ['running', 'stopped', 'starting', 'restoring', 'migrating', 'archiving', "'failed-start'", "'failed-provision'", 'lost'])
    assert.ok(!new RegExp(`\\b${s}:`).test(own), `admin map must not redefine sandbox state ${s}`);
});

test('a resting fault is settled, so it does not keep a list polling fast', () => {
  assert.equal(isSettledState('lost'), true);
  assert.equal(isSettledState('failed-provision'), true);
  assert.equal(isSettledState('starting'), false);
  assert.equal(isSettledState(undefined), false);
});

test('start vs resume is decided once and matches what the API accepts', () => {
  assert.equal(startVerb({ state: 'stopped' }), 'resume');
  assert.equal(startVerb({ state: 'archived' }), 'start');
  // /resume refuses failed-start with 409; /start retries one that ran before.
  assert.equal(startVerb({ state: 'failed-start', startedAt: '2026-11-01T00:00:00Z' }), 'start');
  // A failed-start that never ran has no disk: /start refuses it too.
  assert.equal(startVerb({ state: 'failed-start', startedAt: null }), null);
  for (const s of ['running', 'starting', 'stopping', 'migrating', 'archiving', 'unarchiving', 'restoring', 'lost', 'deleted', 'failed-provision'])
    assert.equal(startVerb({ state: s }), null, s);
  assert.equal(startVerb(null), null);
});

test('the dashboard row, drawer and /tabs all ask startVerb', () => {
  const page = read('../app/dashboard/page.tsx');
  assert.ok(!page.includes("act(s.id, s.state === 'archived' ? 'start' : 'resume')"));
  assert.ok(!page.includes("stopped && h('button', { className: 'btn-secondary text-[12px]', onClick: () => act(s.id, 'resume') }"));
  assert.ok((page.match(/act\(s\.id, startVerb\(s\)\)/g) || []).length >= 3);
  const tabs = read('../app/tabs/page.tsx');
  assert.ok(tabs.includes("/${startVerb(sbx) ?? 'start'}`"));
  assert.ok(tabs.includes('canStart={'));
});

// ── terminal websocket ──────────────────────────────────────────────────────

test('the terminal connects single-flight and ignores events from a replaced socket', () => {
  const src = read('../components/tabs/terminal-tab.tsx');
  const connect = src.slice(src.indexOf('const connect = async'), src.indexOf('const scheduleReconnect'));
  assert.ok(connect.includes('if (disposedRef.current || connectingRef.current) return;'));
  // `connecting` is set before the first await, not after it.
  assert.ok(connect.indexOf("setStatus('connecting')") < connect.indexOf('await '));
  assert.ok(connect.indexOf('connectingRef.current = true') < connect.indexOf('await '));
  assert.ok(connect.includes('} finally { connectingRef.current = false; }'));
  assert.ok(connect.includes('const current = () => wsRef.current === ws;'));
  const onclose = connect.slice(connect.indexOf('ws.onclose'));
  assert.ok(onclose.indexOf('if (!current()) return;') < onclose.indexOf("setStatus('closed')"));
});

// ── CLI login ───────────────────────────────────────────────────────────────

test('/me: only 401/403 means signed out; a 5xx or a network failure is unavailable', () => {
  assert.equal(meOutcome(200), 'ok');
  assert.equal(meOutcome(401), 'signed-out');
  assert.equal(meOutcome(403), 'signed-out');
  assert.equal(meOutcome(500), 'unavailable');
  assert.equal(meOutcome(503), 'unavailable');
  assert.equal(meOutcome(429), 'unavailable');
  assert.equal(meOutcome(null), 'unavailable');
});

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); }, m };
}

test('the handoff remembers which key went out for this login attempt, never the token', () => {
  const s = memStore();
  saveHandoff(s, { state: 'nonce1', keyId: 'key_1', keyName: 'CLI · laptop', prefix: 'pt_live_abcd' });
  assert.ok(!s.m.get(HANDOFF_STORAGE_KEY)!.includes('token'));
  assert.deepEqual(loadHandoff(s, 'nonce1'), { state: 'nonce1', keyId: 'key_1', keyName: 'CLI · laptop', prefix: 'pt_live_abcd' });
  // Another attempt, or a nonce-less one, never sees it.
  assert.equal(loadHandoff(s, 'nonce2'), null);
  assert.equal(loadHandoff(s, ''), null);
  clearHandoff(s);
  assert.equal(loadHandoff(s, 'nonce1'), null);
  // Storage off is not an error.
  saveHandoff(null, { state: 'x', keyId: 'k', keyName: '', prefix: null });
  assert.equal(loadHandoff(null, 'x'), null);
});

test('revoking the handed-off key DELETEs it; a 404 is reported, not treated as done', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const ok = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
  assert.deepEqual(await revokeKey(ok, 'key_1'), { ok: true });
  assert.equal(calls[0].url, '/v1/auth/api-keys/key_1');
  assert.equal(calls[0].init?.method, 'DELETE');
  assert.equal(calls[0].init?.credentials, 'include');
  const gone = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
  assert.equal((await revokeKey(gone, 'key_1')).ok, false);
  const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
  const r = await revokeKey(down, 'key_1');
  assert.ok(!r.ok && /offline/.test(r.error));
});

test('the CLI login page never claims the CLI is signed in, and offers to revoke the key', () => {
  const src = read('../app/cli-auth/page.tsx');
  assert.ok(!src.includes('The CLI is signed in'));
  assert.ok(src.includes('Revoke this key'));
  assert.ok(src.includes("setPhase(e === 'signed-out' ? 'need-login' : 'unavailable')"));
  // The handoff record is written before the page navigates away.
  assert.ok(src.indexOf('saveHandoff(session(), h)') < src.indexOf('window.location.href = url.toString()'));
});

// ── apps deploy poll ────────────────────────────────────────────────────────

test('an app stuck in deploying stops the fast poll after the bound and reads as stalled', () => {
  const now = Date.parse('2026-11-06T12:00:00Z');
  const fresh = { state: 'deploying', updatedAt: new Date(now - 60_000).toISOString() };
  const stuck = { state: 'deploying', updatedAt: new Date(now - STALL_MS - 1).toISOString() };
  assert.equal(deployStalled(fresh, now), false);
  assert.equal(deployStalled(stuck, now), true);
  assert.equal(deployStalled({ state: 'running', updatedAt: stuck.updatedAt }, now), false);
  assert.equal(deployStalled({ state: 'deploying' }, now), false); // no timestamp: assume in flight
  assert.equal(deployPollMs([fresh], now), FAST_POLL_MS);
  assert.equal(deployPollMs([stuck], now), STALLED_POLL_MS);
  assert.equal(deployPollMs([stuck, fresh], now), FAST_POLL_MS);
  assert.equal(deployPollMs([{ state: 'running' }], now), 0);
  assert.equal(deployPollMs([], now), 0);
  const tab = read('../app/dashboard/AppsTab.tsx');
  assert.ok(!tab.includes('setInterval(reload, 4000)'));
  assert.ok(!tab.includes('setInterval(() => setTick((x) => x + 1), 4000)'));
});

// ── volumes + spawn modal ───────────────────────────────────────────────────

test('volume mount rows: resting states read idle, and the guard uses the mounts vocabulary', () => {
  const src = read('../app/dashboard/VolumesTab.tsx');
  assert.match(src, /parked: 'b-mut', unmounted: 'b-mut'/);
  assert.ok(!src.includes("m.state === 'detaching'"));
  assert.ok(src.includes("m.state !== 'mounted' && !m.unflushed"));
});

test('closing the spawn modal clears env, raw env and metadata, which often hold credentials', () => {
  const src = read('../components/spawn-sandbox-modal.tsx');
  const reset = src.slice(src.indexOf('if (!open) {'), src.indexOf('}, [open]);'));
  for (const call of ["setEnvPairs([{ key: '', value: '' }])", "setEnvRaw('')", "setMetadataRaw('')", 'setSecretSel([])', 'setNoCredit(false)'])
    assert.ok(reset.includes(call), call);
});
