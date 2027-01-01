// /ptxp/app's pure decisions, claimed: which sandboxes are boxes (a fork that lost
// its labels still is), which ports a box offers (the link's set), how a preview
// link carries its token, how the metrics store folds into percentiles, drift and
// box history, and that the PTXP field is the CLI's (a pure function of frame and
// width). node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { boxNameError, boxesOf, isBoxRow, parsePorts, previewUrl, renameBox, PORTS_CMD } from '../app/ptxp/app/lib';
import { boxHistory, daily, loadStore, opStats, parseEvents, pct, phaseMedians } from '../app/ptxp/app/metrics-data';
import { BAND_H, INDENT, MARK, field } from '../app/ptxp/app/mark';

test('a box-* sandbox without labels is a box; another label or name is not', () => {
  assert.equal(isBoxRow({ id: '1', state: 'running', name: 'box-main-2', metadata: {} }), true);
  assert.equal(isBoxRow({ id: '2', state: 'running', name: 'anything', metadata: { 'pt.experience': 'box' } }), true);
  assert.equal(isBoxRow({ id: '3', state: 'running', name: 'box-x', metadata: { 'pt.experience': 'other' } }), false);
  assert.equal(isBoxRow({ id: '4', state: 'running', name: 'web' }), false);
  const b = boxesOf([{ id: '5', state: 'running', name: 'box-feat' }, { id: '6', state: 'running', name: 'box-main', metadata: { 'pt.experience': 'box', 'pt.box': 'main' } }]);
  assert.deepEqual(b.map((x) => [x.name, x.unlabelled]), [['main', false], ['feat', true]]);
});

test('a renamed box goes by its sandbox name, not the pt.box it was made with (the CLI\'s rule)', () => {
  const [b] = boxesOf([{ id: '1', state: 'running', name: 'box-marko', metadata: { 'pt.experience': 'box', 'pt.box': 'main2' } }]);
  assert.equal(b.name, 'marko');
  const [legacy] = boxesOf([{ id: '2', state: 'running', name: 'my sandbox', metadata: { 'pt.experience': 'box', 'pt.box': 'dev' } }]);
  assert.equal(legacy.name, 'dev', 'a sandbox not named box-…: pt.box');
});

test('a machine name: letters, digits, - and _, up to 48, unique without case', () => {
  for (const ok of ['main', 'Marko-Mac', 'dev_box-2', 'x'.repeat(48)]) assert.equal(boxNameError(ok, []), null, ok);
  assert.equal(boxNameError('  ', []), 'Enter a name.');
  assert.match(boxNameError('x'.repeat(49), []) || '', /At most 48/);
  for (const bad of ['my box', 'a.b', '-x', '_x', 'a/b', 'ü']) assert.match(boxNameError(bad, []) || '', /Letters, digits/, bad);
  assert.match(boxNameError('retired-main', []) || '', /retired/);
  assert.match(boxNameError('AUTO', []) || '', /reserved/);
  assert.match(boxNameError('Spike', ['main', 'spike']) || '', /named spike already exists/);
  assert.equal(boxNameError('MAIN', ['main'], 'main'), null, 'its own name in another case');
});

test('renameBox PATCHes the sandbox to box-<name>; a 409 says the name is taken', async () => {
  const [b] = boxesOf([{ id: 'sbx_1', state: 'running', name: 'box-main2', metadata: { 'pt.experience': 'box', 'pt.box': 'main2', 'pt.home': 'home' } }]);
  const calls: { url: string; method?: string; body?: any }[] = [];
  const real = globalThis.fetch;
  let answer: { status: number; body: any } = { status: 200, body: { ...b.raw, name: 'box-marko' } };
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const out = await renameBox(b, ' marko ');
    assert.deepEqual(calls[0], { url: '/v1/sandboxes/sbx_1', method: 'PATCH', body: { name: 'box-marko' } });
    assert.equal(out.name, 'marko');
    assert.equal(out.sandboxName, 'box-marko');
    assert.equal(out.home, 'home');
    answer = { status: 409, body: { error: "name 'box-x' is already in use by another active sandbox in this org", code: 'name_taken' } };
    await assert.rejects(renameBox(b, 'x'), /A machine \(or sandbox\) named x already exists/);
    answer = { status: 400, body: { error: 'invalid body', code: 'invalid_name' } };
    await assert.rejects(renameBox(b, 'y'), (e: any) => e.status === 400);
  } finally {
    globalThis.fetch = real;
  }
});

test('ports come from /proc/net/tcp{,6}: LISTEN only, ≥ 1024, never the link agent', () => {
  assert.match(PORTS_CMD, /\/proc\/net\/tcp6/);
  const proc = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1',
    '   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2 1',
    '   2: 00000000:B798 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3 1', // 47000
    '   3: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4 1', // 22
    '   4: 0100007F:1F90 0100007F:D2F0 01 00000000:00000000 00:00000000 00000000  1000        0 5 1', // ESTABLISHED
    '   0: 00000000000000000000000001000000:1389 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 6 1',
  ].join('\n');
  assert.deepEqual(parsePorts(proc), [
    { port: 3000, proc: undefined, loopback: false },
    { port: 5001, proc: undefined, loopback: true },
    { port: 8080, proc: undefined, loopback: true },
  ]);
});

test('a private preview opens with its token; one already in the URL is kept', () => {
  assert.equal(previewUrl({ url: 'https://3000-abc.sbx.platinum.dev/', token: 'tok' }), 'https://3000-abc.sbx.platinum.dev/?t=tok');
  assert.equal(previewUrl({ url: 'https://3000-abc.sbx.platinum.dev/?t=a', token: 'b' }), 'https://3000-abc.sbx.platinum.dev/?t=a');
  assert.equal(previewUrl({ token: 'x' }), null);
});

const T0 = Date.parse('2026-10-20T12:00:00Z');
const line = (o: Record<string, unknown>) => JSON.stringify(o);

test('events: junk lines skipped, ts in seconds or ISO, ok defaults true', () => {
  const evs = parseEvents([
    line({ ts: '2026-10-20T12:00:00Z', op: 'box.create', ms: 12800, box: 'main', phases: { api: 120, provisioning: 9000, setup: 'x' } }),
    'not json', line({ op: 'scan' }), line({ ts: T0 / 1000, op: 'scan', ms: 400, ok: false, error_code: 'eacces' }), '',
  ].join('\n'), 'mac-1');
  assert.equal(evs.length, 2);
  assert.equal(evs[0].ts, T0);
  assert.deepEqual(evs[0].phases, { api: 120, provisioning: 9000 });
  assert.equal(evs[1].ts, T0);
  assert.equal(evs[1].ok, false);
  assert.equal(evs[1].client, 'mac-1');
});

test('nearest-rank percentiles are observed values', () => {
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(pct(xs, 0.5), 50);
  assert.equal(pct(xs, 0.9), 90);
  assert.equal(pct(xs, 0.99), 99);
  assert.equal(pct([7], 0.99), 7);
  assert.ok(Number.isNaN(pct([], 0.5)));
});

test('per-op stats: failures excluded from latency, drift vs the prior days median', () => {
  const evs = parseEvents([
    ...[0, 1, 2, 3, 4, 5, 6].map((d) => line({ ts: T0 + d * 86_400_000, op: 'attach.connect', ms: 1000 })),
    line({ ts: T0 + 7 * 86_400_000, op: 'attach.connect', ms: 1300 }),
    line({ ts: T0 + 7 * 86_400_000, op: 'attach.connect', ms: 99_999, ok: false }),
  ].join('\n'), 'c');
  const [s] = opStats(evs);
  assert.equal(s.op, 'attach.connect');
  assert.equal(s.n, 9);
  assert.equal(s.fails, 1);
  assert.equal(s.p99, 1300);
  assert.equal(s.days.length, 8);
  assert.ok(Math.abs((s.drift ?? 0) - 0.3) < 1e-9);
  assert.equal(daily(evs).at(-1)?.n, 1);
});

test('phases and box history', () => {
  const evs = parseEvents([
    line({ ts: T0, op: 'box.create', ms: 12000, box: 'main', phases: { api: 100, running: 11000 } }),
    line({ ts: T0 + 1000, op: 'box.start', ms: 6000, box: 'main' }),
    line({ ts: T0 + 2000, op: 'box.fork', ms: 12800, box: 'feat' }),
    line({ ts: T0 + 3000, op: 'scan', ms: 300 }),
  ].join('\n'), 'c');
  assert.deepEqual(phaseMedians(evs.filter((e) => e.op === 'box.create')), [{ phase: 'api', ms: 100, n: 1 }, { phase: 'running', ms: 11000, n: 1 }]);
  const h = boxHistory(evs);
  assert.deepEqual(h.map((b) => [b.box, b.events.length]), [['main', 2], ['feat', 1]]);
});

test('the store: a missing volume is empty, day folders outside the range are never listed', async () => {
  const missing = await loadStore(async () => { throw Object.assign(new Error('nf'), { status: 404, body: { code: 'volume_not_found' } }); }, async () => null, 7, T0);
  assert.deepEqual(missing, { missing: true, events: [], files: 0, skipped: 0 });

  const listed: string[] = [];
  const get = async (p: string) => {
    const path = new URL('http://x' + p).searchParams.get('path')!;
    listed.push(path);
    if (path === '/events') return { entries: ['2026-10-01', '2026-10-19', '2026-10-20', 'junk'].map((d) => ({ path: `/events/${d}`, type: 'dir' })) };
    return { entries: [{ path: `${path}/mac.jsonl`, type: 'file' }, { path: `${path}/README`, type: 'file' }] };
  };
  const read = async (_v: string, p: string) => line({ ts: p.includes('10-19') ? T0 - 86_400_000 : T0 - 1000, op: 'scan', ms: 5 });
  const s = await loadStore(get, read, 7, T0);
  assert.equal(s.missing, false);
  assert.equal(s.events.length, 2);
  assert.ok(!listed.includes('/events/2026-10-01'));
  assert.equal(s.events[0].client, 'mac');
});

test('the PTXP field: the mark on rows 1–4 at INDENT, a pure function of (frame, width)', () => {
  const f = field(5, 80);
  assert.equal(f.length, BAND_H);
  assert.ok(f.every((r) => r.length === 80));
  MARK.forEach((row, i) => [...row].forEach((ch, j) => { if (ch !== ' ') assert.equal(f[1 + i][INDENT + j].ch, ch); }));
  assert.deepEqual(field(5, 80), f);
  assert.notDeepEqual(field(6, 80), f);
});
