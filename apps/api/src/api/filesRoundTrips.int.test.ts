// SEQUENTIAL DATABASE ROUND TRIPS OF A SANDBOX FILES REQUEST, and
// flags.files_fast_path (api/sandboxes.ts loadRunning, prefetchFilesRow).
//
// A files request after a few idle seconds waited for four reads in a row
// before it dialled the host (prod us-east 2026-12-15, 9.3 ms each):
//
//   d=1  the host region   (sandboxRegionRouter, prefetched) and, for a write or
//                          delete, the org suspension / tombstone checks
//   d=2  the cached row    (the capability and sealed-browser gates, loadSbxCached, 1 s)
//   d=3  the fresh row     (loadRunning: read on EVERY request)
//   d=4  the host address  (vsockProxyURLFor, cached 5 s)
//
// With the setting on, the guard takes the gates' cached row, and that row and
// the host address are read as the request arrives, beside d=1: one round trip
// cold, none warm. Off, a warm request still reads the fresh row: one.
//
// A stand-in host agent answers the vsock RPCs, so the whole route runs: the
// write's spool, the read's stream, the delete. Real Postgres; owns its fixtures.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { hostA_CERT, hostA_KEY } from '../orgSecrets/testCerts';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.PT_REGION = 'eu-west';
const dir = mkdtempSync(join(tmpdir(), 'files-rt-'));
writeFileSync(join(dir, 'ca.pem'), hostA_CERT);
const files = new Map<string, Uint8Array>();
let rpcs = 0;
const frame = (o: unknown, tail?: Uint8Array) => {
  const body = Buffer.from(JSON.stringify(o));
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length, 0);
  return new Response(Buffer.concat([head, body, ...(tail ? [Buffer.from(tail)] : [])]), { headers: { 'content-type': 'application/octet-stream' } });
};
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: hostA_CERT, key: hostA_KEY }, async fetch(req) {
  rpcs++;
  const buf = Buffer.from(await req.arrayBuffer());
  const n = buf.readUInt32BE(0);
  const op = JSON.parse(buf.subarray(4, 4 + n).toString()) as { op: string; path: string };
  if (op.op === 'write_file') {
    const bytes = new Uint8Array(buf.subarray(4 + n));
    files.set(op.path, bytes);
    return frame({ ok: true, size: bytes.byteLength, mode: 0o644, file_mode: 0o644 });
  }
  if (op.op === 'read_file') {
    const bytes = files.get(op.path);
    return bytes ? frame({ ok: true, size: bytes.byteLength, mode: 0o644 }, bytes) : frame({ ok: false, error: `open ${op.path}: no such file or directory` });
  }
  if (op.op === 'delete_path') { files.delete(op.path); return frame({ ok: true }); }
  return frame({ ok: false, error: `unknown op: ${op.op}` });
} });
process.env.PT_VSOCK_PROXY_PORT = String(server.port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'ca.pem');
const { sandboxesRoute, prefetchFilesRow, invalidateSbx } = await import('./sandboxes');
const { sandboxRegionRouter, prefetchSandboxRegion, __resetProxyDecisionCacheForTests } = await import('../crossRegionProxy');
const { __resetPublicPathForTest, vsockProxyHostFor, forgetProxyRoute, proxyRouteCached } = await import('../invmAgent');
const { getOrgSuspension, _resetOrgSuspensionCache } = await import('../orgSuspension');
const { isOrgTombstoned, _resetOrgTombstoneCache } = await import('../orgTombstone');
const { __setConfigValueForTest } = await import('../config');
const { DB_READY, dbTest, intPg } = await import('../test/integration');
const { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } = await import('../test/factories');
const { roundTrips } = await import('../test/roundTrips');

const pg = intPg();
let org = '', host = '', tpl = '', sbx = '';

// The org's side as server.ts runs it: auth, the org gates (the region and files
// prefetches first; a write's suspension and tombstone checks together, a
// delete's suspension check), the region router, the routes.
const app = new Hono();
app.use('/v1/*', async (c, next) => {
  c.set('auth' as never, { role: 'org', orgId: org, scopes: ['*'] } as never);
  prefetchSandboxRegion(c.req.raw);
  prefetchFilesRow(c);
  const m = c.req.method;
  if (m !== 'GET' && m !== 'HEAD') {
    const tomb = m !== 'DELETE' ? isOrgTombstoned(org) : null;
    if (await getOrgSuspension(org)) return c.json({ code: 'organization_suspended' }, 403);
    if (tomb && await tomb) return c.json({ code: 'organization_deleted' }, 410);
  }
  await next();
});
app.use('/v1/sandboxes/:id/*', sandboxRegionRouter);
app.route('/v1/sandboxes', sandboxesRoute);

const PATH = '/tmp/rt-40k.bin';
const payload = new Uint8Array(40 * 1024).map((_, i) => (i * 7) & 0xff);
const ops = {
  write: () => app.request(`/v1/sandboxes/${sbx}/files?path=${PATH}`, { method: 'PUT', body: payload, headers: { 'content-type': 'application/octet-stream', 'content-length': String(payload.byteLength) } }),
  read: () => app.request(`/v1/sandboxes/${sbx}/files?path=${PATH}&offset=0&limit=16777216`),
  delete: () => app.request(`/v1/sandboxes/${sbx}/files?path=${PATH}&recurse=true`, { method: 'DELETE' }),
};

/** Every per-request cache this request could hit, empty: a request after a few idle seconds. */
function cold() {
  __resetProxyDecisionCacheForTests();
  __resetPublicPathForTest();
  _resetOrgSuspensionCache();
  _resetOrgTombstoneCache();
  invalidateSbx(sbx);
}

async function measure(op: keyof typeof ops, latencyMs = 40) {
  const before = rpcs;
  const { result: res, rt, stmts } = await roundTrips(async () => {
    const r = await ops[op]();
    // A read streams its body after its headers: drain it inside the trace.
    const body = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, body };
  }, latencyMs);
  // A read names a window (offset, limit), as the SDKs' readRange does: 206.
  expect(res.status, `${op}: ${new TextDecoder().decode(res.body).slice(0, 200)}`).toBe(op === 'read' ? 206 : 200);
  if (op === 'read') expect(Buffer.compare(Buffer.from(res.body), Buffer.from(payload))).toBe(0);
  expect(rpcs).toBe(before + 1);
  // The detached last_activity_at bump is never waited for.
  const trace = stmts.filter((s) => !s.sql.includes('pg_catalog') && !s.sql.includes('last_activity_at'))
    .map((s) => `d=${s.depth} ${s.sql}`).join('\n');
  return { rt, trace };
}

const fastFor = (on: boolean | undefined) =>
  __setConfigValueForTest('limits.org_overrides', on === undefined ? {} : { [org]: { filesFastPath: on } });

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  tpl = await makeTemplate(pg);
  await pg`UPDATE hosts SET public_ip='127.0.0.1', internal_ip=NULL, last_heartbeat=now() WHERE id=${host}`;
  sbx = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'running' });
  await pg`UPDATE sandboxes SET internal_ip='10.9.0.2' WHERE id=${sbx}`;
  __setConfigValueForTest('flags.files_fast_path', undefined);
});
afterAll(async () => {
  __setConfigValueForTest('limits.org_overrides', {});
  if (DB_READY) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${sbx}`;
    await pg`DELETE FROM sandboxes WHERE id=${sbx}`;
    await pg`DELETE FROM audit_events WHERE org_id=${org}`;
    await pg`DELETE FROM templates WHERE id=${tpl}`; await pg`DELETE FROM hosts WHERE id=${host}`;
    await cleanupOrg(pg, org);
  }
  await pg.end(); server.stop(true); rmSync(dir, { recursive: true, force: true });
});

dbTest('off (the default): cold, a write, a read and a delete each wait for four reads in a row', async () => {
  fastFor(undefined);
  for (const op of ['write', 'read', 'delete'] as const) {
    cold();
    const { rt, trace } = await measure(op);
    expect(trace).toContain('host_region');
    expect(trace).toContain('select "id", "name", "org_id"');
    expect(trace).toContain('select "id", "state", "internal_ip", "deleted_at"');
    expect(trace).toContain('SELECT h.public_ip');
    if (op !== 'read') expect(trace).toContain('org_suspensions');
    expect(rt, `${op}\n${trace}`).toBe(4);
  }
});

// Warm: four requests inside the row cache's second, so the replies are held 10 ms, not 40.
dbTest('off: warm, each request still reads its row', async () => {
  fastFor(undefined);
  cold();
  await measure('write', 10);
  for (const op of ['read', 'delete', 'write'] as const) {
    const { rt, trace } = await measure(op, 10);
    expect(trace).toContain('select "id", "state", "internal_ip", "deleted_at"');
    expect(rt, `${op}\n${trace}`).toBe(1);
  }
});

dbTest('filesFastPath on: cold, the row and the host address are read beside the org checks, one round trip', async () => {
  fastFor(true);
  for (const op of ['write', 'read', 'delete'] as const) {
    cold();
    const { rt, trace } = await measure(op);
    expect(trace).toContain('SELECT h.public_ip');
    // One row read, shared by the gates and the guard; never the guard's own fresh read.
    expect(trace.match(/select "id", "name", "org_id"/g)?.length, trace).toBe(1);
    expect(trace).not.toContain('select "id", "state", "internal_ip", "deleted_at"');
    expect(rt, `${op}\n${trace}`).toBe(1);
  }
});

dbTest('filesFastPath on: with the region already known, the gates still join the arriving row read', async () => {
  fastFor(true);
  cold();
  await measure('delete');
  // Region (30 s) and host address (5 s) stay cached; only the row (1 s) and the org checks expire.
  invalidateSbx(sbx);
  _resetOrgSuspensionCache();
  const { rt, trace } = await measure('delete');
  expect(trace.match(/select "id", "name", "org_id"/g)?.length, trace).toBe(1);
  expect(rt, trace).toBe(1);
});

dbTest('filesFastPath on: warm, a write, read and delete back to back wait for no read at all', async () => {
  fastFor(true);
  cold();
  await measure('write', 10);
  for (const op of ['read', 'delete', 'write'] as const) {
    const { rt, trace } = await measure(op, 10);
    expect(rt, `${op}\n${trace}`).toBe(0);
  }
});

dbTest('filesFastPath on: a stop written here while the request\'s row read is out is seen: 409, no host call', async () => {
  fastFor(true);
  cold();
  const before = rpcs;
  try {
    const traced = roundTrips(async () => {
      const r = await ops.read();
      return { status: r.status, body: await r.json().catch(() => ({})) as any };
    }, 100);
    // Outside the trace (so not held): the stop commits while the arriving read
    // is out (held 100 ms, margin for a slow commit). That read ran first, and
    // its row says running.
    await Bun.sleep(10);
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx}`;
    invalidateSbx(sbx);
    const { result } = await traced;
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(result.body.code).toBe('sandbox_not_running');
    expect(rpcs).toBe(before);
  } finally {
    await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sbx}`;
    invalidateSbx(sbx);
  }
});

dbTest('a host address read out when the host moved the sandbox answers its caller but stores nothing', async () => {
  cold();
  await roundTrips(async () => {
    const pending = vsockProxyHostFor(sbx);
    await Bun.sleep(10);
    forgetProxyRoute(sbx);
    expect(await pending).toBe('127.0.0.1');
  }, 40);
  expect(proxyRouteCached(sbx)).toBe(false);
  // The next lookup reads, and stores.
  expect(await vsockProxyHostFor(sbx)).toBe('127.0.0.1');
  expect(proxyRouteCached(sbx)).toBe(true);
});

dbTest('filesFastPath false for the org wins over the flag', async () => {
  __setConfigValueForTest('flags.files_fast_path', true);
  fastFor(false);
  try {
    cold();
    expect((await measure('delete')).rt).toBe(4);
  } finally { __setConfigValueForTest('flags.files_fast_path', undefined); }
});

dbTest('filesFastPath on: a sandbox deleted by a lifecycle write here answers 404 at once, without a host call', async () => {
  fastFor(true);
  cold();
  await measure('write');
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sbx}`;
  invalidateSbx(sbx);
  try {
    const before = rpcs;
    const r = await ops.read();
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).code).toBe('sandbox_not_found');
    expect(rpcs).toBe(before);
  } finally {
    await pg`UPDATE sandboxes SET deleted_at = NULL WHERE id = ${sbx}`;
    invalidateSbx(sbx);
  }
});
