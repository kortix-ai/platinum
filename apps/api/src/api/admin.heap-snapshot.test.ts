// AN OPERATOR MUST BE ABLE TO ASK FOR A HEAP SNAPSHOT.
//
// memoryWatch writes one on its own thresholds. On 2026-09-23 those thresholds
// were wrong for the leak prod actually had — the gate reads external bytes,
// external sat at roughly half of RSS, and the control plane handed itself over
// ~62 times that day without ever writing one. Getting a snapshot off a live
// process meant editing a constant and shipping it through three lanes, which
// is not a loop anyone runs while an incident is open.
//
// So the endpoint is the loop, and these tests pin the three things that make
// it safe to call on production: it writes where it is told, it refuses to run
// two heap walks at once, and it reports a failure instead of throwing.

import { test, expect, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adminRoute } from './admin';

// A heap walk is ~0.6 s on a laptop and passed 5 s on a loaded CI box (main,
// 2026-10-20); one overrun then held the single-walk lock into the next test,
// which saw 409/409. Every test here walks the heap.
const WALK_MS = 60_000;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: 'org_test', apiKeyId: null });
  await next();
});
app.route('/a', adminRoute);

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'heap-ep-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  delete process.env.PT_HEAP_SNAPSHOT_DIR;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('it writes a snapshot and says where it landed', async () => {
  const dir = tempDir();
  process.env.PT_HEAP_SNAPSHOT_DIR = dir;

  const res = await app.request('/a/heap-snapshot', { method: 'POST' });
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;

  // The path is real, inside the directory we asked for, and parseable.
  expect(body.path.startsWith(dir)).toBe(true);
  expect(readdirSync(dir).filter((f) => f.startsWith('heap-')).length).toBe(1);
  const snap = JSON.parse(await Bun.file(body.path).text());
  expect(Array.isArray(snap.nodes)).toBe(true);

  // The caller is told what it cost and how to read it — the walk blocks the
  // event loop, so an operator deciding whether to call it again needs both.
  expect(typeof body.ms).toBe('number');
  expect(body.analyse).toContain('heap-holders.ts');
}, WALK_MS);

test('the directory is read per request, not frozen at boot', async () => {
  // This is the whole reason heapSnapshotDir() exists rather than the module
  // constant: two calls in one process must be able to land in two places.
  const a = tempDir(), b = tempDir();
  process.env.PT_HEAP_SNAPSHOT_DIR = a;
  const first = (await (await app.request('/a/heap-snapshot', { method: 'POST' })).json()) as any;
  process.env.PT_HEAP_SNAPSHOT_DIR = b;
  const second = (await (await app.request('/a/heap-snapshot', { method: 'POST' })).json()) as any;

  expect(first.path.startsWith(a)).toBe(true);
  expect(second.path.startsWith(b)).toBe(true);
}, WALK_MS);

test('a second concurrent walk is refused, not queued', async () => {
  // Two heap walks at once double an event-loop pause that is already the
  // expensive part of this endpoint. 409 tells the caller to wait; queueing
  // would hide the cost and let N operators stack N pauses.
  const dir = tempDir();
  process.env.PT_HEAP_SNAPSHOT_DIR = dir;

  const [one, two] = await Promise.all([
    app.request('/a/heap-snapshot', { method: 'POST' }),
    app.request('/a/heap-snapshot', { method: 'POST' }),
  ]);
  const codes = [one.status, two.status].sort();
  expect(codes).toEqual([200, 409]);
  const refused = one.status === 409 ? one : two;
  expect(((await refused.json()) as any).code).toBe('conflict');

  // And the flag clears: the next call succeeds.
  const after = await app.request('/a/heap-snapshot', { method: 'POST' });
  expect(after.status).toBe(200);
}, WALK_MS);

test('an unwritable directory reports 503 rather than throwing', async () => {
  // A snapshot that cannot be written must not take the admin route down with
  // it. /proc is present on Linux CI and refuses a mkdir; on a machine where
  // the path is somehow writable the endpoint is still allowed to succeed.
  process.env.PT_HEAP_SNAPSHOT_DIR = '/proc/pt-heap-snapshot-must-not-exist';
  const res = await app.request('/a/heap-snapshot', { method: 'POST' });
  expect([200, 503]).toContain(res.status);
  const body = (await res.json()) as any;
  if (res.status === 503) {
    expect(body.error).toContain('did not produce');
    expect(body.dir).toBe('/proc/pt-heap-snapshot-must-not-exist');
  }
}, WALK_MS);
