// Fence for the cloud-hypervisor identity the heartbeat carries.
//
// 2026-08-14: CH patch 0004 was merged at 12:28 UTC (#654) and reached no host.
// It could not — NOTHING ROLLS CLOUD-HYPERVISOR. infra/deploy-hosts.sh has zero
// CH logic and infra/ch/install.sh runs only when a host is first provisioned,
// so all three prod boxes were still executing binaries written 2026-06-19,
// 2026-08-03 and 2026-08-05, none of which contained the patch. They had also
// drifted apart from each other (ams-1 4643976 bytes / sha 0ebb9e0c; ams-2 and
// ams-3 byte-identical at 4629384 / 7c44cefd). Nothing in this database could
// have said so, because the VMM had no identity to be stale.
//
// This suite pins the plumbing end to end, because the failure it replaces is
// a signal that exists and never arrives.
import { test, expect, mock, describe } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC   = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
const AGENT = readFileSync(
  join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/main.go'), 'utf8');

test('the heartbeat body accepts a CH identity, and it is optional', () => {
  const body = SRC.slice(SRC.indexOf('const HeartbeatBody'), SRC.indexOf('const CompleteBody'));
  expect(body).toContain('ch: z.object(');
  // Optional => an agent that predates the field still validates. A required
  // field here would 400 every un-rolled host's heartbeat and take the fleet
  // out mid-roll.
  expect(/ch: z\.object\(\{[\s\S]*?\}\)\.optional\(\)/.test(body)).toBe(true);
});

test('a beat carrying ONLY the CH identity still reaches the metadata write', () => {
  // The metadata block is guarded by a big disjunction. A field missing from it
  // is parsed, accepted, and silently dropped — which is the same shape as the
  // signal never existing at all. Pinned against THAT guard line specifically,
  // and without its trailing `) {`, so adding a later field to the disjunction
  // does not fail this test for a reason that has nothing to do with it.
  const guard = SRC.split('\n').find((l) => l.includes('if (body.cpuUsedPct !== undefined'));
  expect(guard).toBeDefined();
  expect(guard).toContain('|| body.ch !== undefined');
});

test('an absent identity DELETES the key rather than latching the last one', () => {
  // The load-bearing half. Every other assignment in that block only ever
  // writes, so a host rolled back to an agent that does not report this would
  // keep displaying the sha256 and patch set it last sent — a stale artifact
  // identity, i.e. exactly the failure the field exists to end. `mem_used_pct`
  // has the same treatment for the same reason, documented above it.
  //
  // Gated on `body.ch?.sha256` rather than on presence: a host that cannot read
  // its own cloud-hypervisor still SENDS a ch (the beat builds it
  // unconditionally), and that one is the zero Identity — no sha, empty arrays.
  // Storing it would read as "fully patched". The route-level proof is in the
  // NO cloud-hypervisor case at the bottom of this file; this pins the source.
  expect(SRC).toMatch(/if \(body\.ch\?\.sha256\) md\.ch = body\.ch;\s*\n\s*else delete md\.ch;/);
});

test('the host-agent sends the key the control plane parses', () => {
  // The repo has done this exact thing before: the writer said `md.load1` and
  // the reader said `metadata->>'loadAvg1'`, so the scheduler's load gate never
  // fired for months with a test pinning the wrong side. Both halves of this
  // one are in the repo, so pin both.
  expect(AGENT).toContain('body["ch"] = map[string]any{');
  const beat = AGENT.slice(AGENT.indexOf('body["ch"] = map[string]any{'));
  const zod  = SRC.slice(SRC.indexOf('ch: z.object('));
  for (const k of ['sha256', 'patches', 'missing']) {
    expect(beat).toContain(`"${k}":`);   // Go side
    expect(zod).toContain(`${k}:`);      // zod side
  }
});

test('the identity is sent on EVERY beat, not the 30 s branch', () => {
  // The 30 s branch (tick%6) is for near-immutable bulk like templatePresence.
  // This key must not ride it: the CP deletes the key on any beat that omits
  // it, so a field sent one beat in six would spend five of them absent. It is
  // ~120 bytes and chIdent() caches against the binary's size+mtime, so the
  // cost of sending it always is one stat.
  const idx  = AGENT.indexOf('body["ch"] = map[string]any{');
  const gate = AGENT.indexOf('if tick%6 == 0 {');
  expect(idx).toBeGreaterThan(0);
  expect(gate).toBeGreaterThan(0);
  expect(idx).toBeLessThan(gate);
});

// ---------------------------------------------------------------------------
// THE WIRE. Everything above this line is a source grep, and a source grep
// cannot see the shape of the bytes Go actually puts on the socket — which is
// how the trap below got all the way to a review.
//
// Go's append() on a nil slice leaves it nil when it appends nothing, and
// encoding/json renders a nil []string as `null`, not `[]`. So chpatch.Audit,
// which builds present/missing with bare append(), emits
//
//     fully-patched host  {"sha256":"…","patches":["0002","0003","0004"],"missing":null}
//     no cloud-hypervisor {"sha256":"","patches":null,"missing":null}
//
// — measured with `go run` against the real struct, not reasoned about. Against
// a zod `z.array(z.string())` that is "Expected array, received null", the bare
// HeartbeatBody.parse() at the top of the route throws, and server.ts's onError
// turns a ZodError into 400. last_heartbeat is never written, because the throw
// precedes the UPDATE.
//
// WHAT MAKES IT A TRAP RATHER THAN A BUG: re-probed on all three prod hosts
// while writing this — ams-1 (sha 0ebb9e0c) and ams-2/ams-3 (both 7c44cefd) all
// carry 0002's and 0003's markers and none carry 0004's — so every box sends two
// non-empty arrays and this ships green.
// THE DETONATION IS THE FIX WORKING. An operator reads the page this PR
// adds, runs infra/ch/install.sh as it instructs, the new binary contains every
// marker, missing becomes nil — and that host's every beat 400s from then on.
// Five minutes later reconciler.ts's demoteSilentHosts flips it to 'lost' and
// EXPECTS_HEARTBEAT drops it from scheduling. Remediate all three and the fleet
// is 'lost' with no sandbox able to be placed anywhere.
//
// So these POST the exact Go bytes at the REAL hostsRoute.
// ---------------------------------------------------------------------------

// Minimal stand-in for ../db/client: the heartbeat reads nothing this file
// asserts on, and the ONE thing it must be possible to see is what lands in
// hosts.metadata, so update() records instead of swallowing. Same idiom as
// hosts.recovery.test.ts, which drives this identical route.
const updates: any[] = [];
function dbHandle(): any {
  const select = () => {
    const b: any = {
      from: () => b, where: () => b, limit: () => b, orderBy: () => b,
      then: (res: any, rej: any) => Promise.resolve([]).then(res, rej),
    };
    return b;
  };
  return {
    select,
    insert: () => ({ values: () => Promise.resolve(undefined) }),
    update: () => ({ set: (values: any) => ({ where: async () => { updates.push(values); } }) }),
    execute: async () => [],
    transaction: async (fn: any) => fn(dbHandle()),
  };
}
mock.module('../db/client', () => ({ db: dbHandle(), sql: {}, url: '' }));
mock.module('../audit', () => ({ audit: async () => undefined }));

const { hostsRoute } = await import('./hosts');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: 'host_A', apiKeyId: 'key_a', orgId: 'org_admin', scopes: ['host:*'] });
  await next();
});
// server.ts's ZodError branch, verbatim in effect: field-prefixed first issue,
// status 400. Copied rather than imported because importing server.ts starts a
// listener; the grading that matters is "did the schema reject this body".
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') {
    const f = err.issues?.[0];
    const field = f?.path?.length ? f.path.join('.') : '';
    return c.json({ error: field ? `${field}: ${f.message}` : (f?.message ?? 'bad'), code: 'bad_request' }, 400);
  }
  return c.json({ error: String(err?.message ?? err) }, 500);
});
app.route('/', hostsRoute);

/** POST a RAW body string — not an object. The bytes are the whole point. */
async function beat(raw: string): Promise<{ status: number; body: any }> {
  updates.length = 0;
  const r = await app.request('/host_A/heartbeat', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
  });
  return { status: r.status, body: await r.json() };
}

/**
 * The metadata patch the route actually put in its UPDATE.
 *
 * Not a plain object: hosts.ts merges with `COALESCE(metadata,'{}') || $n::jsonb`
 * so a concurrent cordon writer is not clobbered (the 2026-08-06 vanishing-cordon
 * fix). Compile the real expression and read the jsonb parameter back out, so
 * this asserts on what Postgres would be sent rather than on a replica of it.
 */
function writtenMd(): any {
  const expr = updates.map((u) => u.metadata).filter(Boolean).at(-1);
  if (!expr) return undefined;
  const { params } = new PgDialect().sqlToQuery(expr as any);
  for (const p of params as any[]) {
    if (typeof p === 'string' && p.startsWith('{')) { try { return JSON.parse(p); } catch { /* not the jsonb one */ } }
  }
  return undefined;
}

describe('the exact bytes chpatch puts on the wire', () => {
  // Produced by `go run` over chpatch.Audit + the map main.go builds. Pasted
  // verbatim, key order and all, so this test fails if the Go side ever starts
  // emitting a shape the CP has not been taught to eat.
  test('a FULLY PATCHED host is accepted — missing:null is Go for "nothing missing"', async () => {
    const { status, body } = await beat(
      '{"vms":[],"ch":{"missing":null,"patches":["0002","0003","0004"],"sha256":"b37c53f05657295e9db01235233a2e4281e61732daaf3c44c3318450747184e4"}}');
    expect({ status, error: body?.error }).toEqual({ status: 200, error: undefined });
    // …and it is stored as an ARRAY, so every reader (dashboard, future alert)
    // gets `.length` rather than a TypeError on null.
    expect(writtenMd()?.ch).toEqual({
      sha256: 'b37c53f05657295e9db01235233a2e4281e61732daaf3c44c3318450747184e4',
      patches: ['0002', '0003', '0004'], missing: [],
    });
  });

  test('PROD TODAY is accepted — the control that proves the trap is latent, not visible', async () => {
    // 0002+0003 in, 0004 out: both arrays non-empty, which is why this rolls
    // out green and detonates only once someone takes the fix.
    const { status, body } = await beat(
      '{"vms":[],"ch":{"missing":["0004"],"patches":["0002","0003"],"sha256":"0ebb9e0c"}}');
    expect({ status, error: body?.error }).toEqual({ status: 200, error: undefined });
    expect(writtenMd()?.ch?.missing).toEqual(['0004']);
  });

  test('a host with NO cloud-hypervisor is accepted, and reads as UNKNOWN — never as clean', async () => {
    // chIdent()'s error path returns the ZERO chpatch.Identity: sha256 "" and
    // both slices nil, regardless of what Audit does. That is a host mid-
    // install, and the honest rendering is "we do not know what VMM is here".
    // Normalising those nulls to [] and storing them would say `missing: []` —
    // "fully patched" — about a box with no hypervisor at all: an artifact
    // identity asserting health it never measured, which is the exact class
    // (#218, #646, and this PR's own subject) this repo keeps paying for.
    const { status, body } = await beat('{"vms":[],"ch":{"missing":null,"patches":null,"sha256":""}}');
    expect({ status, error: body?.error }).toEqual({ status: 200, error: undefined });
    expect(writtenMd()?.ch).toBeUndefined();
  });

  test('a beat with no ch at all still works — an un-rolled agent must not 400', async () => {
    const { status } = await beat('{"vms":[]}');
    expect(status).toBe(200);
  });

  test('a WRONG-TYPED identity is still rejected — tolerance is for null, not for garbage', async () => {
    // The tempting one-liner is `.catch([])`, which would swallow this into
    // "nothing missing" and report a false all-clear on a host whose agent is
    // emitting nonsense. null means empty; anything else is a bug worth a 400.
    const { status, body } = await beat('{"vms":[],"ch":{"missing":[4],"patches":[],"sha256":"x"}}');
    expect(status).toBe(400);
    expect(body.error).toContain('ch.missing');
  });
});
