// The public volume operations against the routes they stand for, through the
// WHOLE server with real API keys: a view or an action must be let in, refused
// and recorded exactly as its earlier route is, for every kind of caller.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeSandbox, makeTemplate, cleanupOrg } from './test/factories';
import { useFakeObjectStorage } from './test/objectStorage';
import { VOLUME_SELECTORS, queryPathParams } from './volumeOperations';

process.env.PORT = '0';
const restoreStorage = useFakeObjectStorage();
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = (p: string) => p + '01' + Array.from(randomBytes(24), (b) => CROCKFORD[b % 32]).join('');
const hex = () => randomBytes(3).toString('hex');
// A1 and A2 start the same: one is driven by the new form, the other by the earlier route.
const A1 = { id: ulid('vol_'), name: `op-new-${hex()}` }, A2 = { id: ulid('vol_'), name: `op-old-${hex()}` };
const B = { id: ulid('vol_'), name: `op-other-${hex()}` };
let ORG = '', ORG2 = '', SBX = '';
const keys: Record<string, string> = {};

async function key(org: string, scopes: string[]): Promise<string> {
  const pub = `vo${randomBytes(5).toString('hex')}`, token = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${'key_' + pub}, ${org}, ${'pt_live_' + pub}, ${createHash('sha256').update(token).digest('hex')}, ${pg!.json(scopes)}, 'volume operations')`;
  return token;
}
async function call(who: string | null, method: string, path: string, body?: unknown) {
  for (;;) {
    const r = await fetch(`http://127.0.0.1:${srv!.port}${path}`, { method, body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
      headers: { ...(who ? { authorization: `Bearer ${keys[who]}` } : {}), 'content-type': 'application/json' } });
    const text = await r.text();
    // The write ceiling is the same for both forms (its own test is below).
    if (r.status === 429 && text.includes('org_mutation')) { await Bun.sleep(150); continue; }
    let json: any = text;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: r.status, body: json };
  }
}

const VALUES: Record<string, string> = { tag: 'v1', ref: 'head', id: 'red_none', mount: 'mnt_none' };
/** Both forms of one choice, addressing volume `v` and sandbox `sbx`. */
function forms(op: string, param: string, name: string, serves: string, v: string, sbx: string) {
  const [method, path] = op.split(' ') as [string, string], [oldMethod, oldPath] = serves.split(' ') as [string, string];
  const need = queryPathParams(op, serves);
  const own: Record<string, string> = { v, id: sbx, mount: '%2Fdata' };
  const extra = { path: '/x', commit: 'head', from: 'head', to: 'head', timeout: '1' };
  const q = (more: Record<string, string>) => new URLSearchParams({ ...extra, ...more }).toString();
  return {
    now: [method, `${path.replace(/\{(\w+)\}/g, (_, n) => own[n]!)}?${q({ [param]: name, ...Object.fromEntries(need.map((n) => [n, VALUES[n]!])) })}`] as const,
    was: [oldMethod, `${oldPath.replace(/\{(\w+)\}/g, (_, n) => (need.includes(n) ? encodeURIComponent(VALUES[n]!) : own[n]!))}?${q({})}`] as const,
  };
}
const CASES = Object.entries(VOLUME_SELECTORS).flatMap(([op, s]) => Object.entries(s.choices).map(([name, c]) => ({ op, param: s.param, name, serves: c.serves })));

/** An answer without what differs between two equal calls: the two volumes' ids and names, times, new ids. */
const blank = (x: unknown) => JSON.parse([A1, A2].reduce((s, v) => s.replaceAll(v.id, '<id>').replaceAll(v.name, '<name>'), JSON.stringify(x ?? null))
  .replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"<time>"').replace(/\b(red|vc|req|run|cmd)_[0-9A-Za-z]+/g, '<$1>'));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg); ORG2 = await makeOrg(pg);
  for (const v of [A1, A2, B]) {
    await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, fs_type, created_at)
             VALUES (${v.id}, ${ORG}, ${v.name}, 1, 'available', 'vol', 'vold', 'block', '2026-01-01')`;
    const commit = ulid('vc_');
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${commit}, ${v.id}, ${ORG}, 1, true, 'fast', 'user', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 1, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${commit}, commit_seq = 1, durable_seq = 1 WHERE id = ${v.id}`;
  }
  const host = await makeHost(pg), tpl = await makeTemplate(pg, { orgId: ORG } as any);
  SBX = await makeSandbox(pg, { orgId: ORG, hostId: host, templateId: tpl, state: 'running' } as any);
  keys.full = await key(ORG, ['*']);
  keys.read = await key(ORG, ['volumes:read']);
  keys.write = await key(ORG, ['volumes:write']);
  keys.sandboxes = await key(ORG, ['sandboxes:*']);
  keys.sandboxRead = await key(ORG, ['sandboxes:read']);
  keys.confinedElsewhere = await key(ORG, ['volumes:write', `volume:${B.id}`]);
  keys.confinedHere = await key(ORG, ['volumes:write', `volume:${A1.id}`]);
  keys.otherOrg = await key(ORG2, ['*']);
  keys.otherOrgConfined = await key(ORG2, ['volumes:write', `volume:${A1.id}`]);
  keys.bogus = 'pt_live_nope_00000000000000000000000000000000';
  srv = (await import('./server')).default as any;
}, 60_000); // the whole server's import

afterAll(async () => {
  restoreStorage();
  if (!pg) return;
  try { srv?.stop?.(true); } catch { /* already down */ }
  try {
    for (const o of [ORG, ORG2]) {
      await pg`DELETE FROM api_keys WHERE org_id = ${o}`;
      await pg`DELETE FROM volumes WHERE org_id = ${o}`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
      await cleanupOrg(pg, o);
    }
  } finally { await pg.end(); }
});

dbTest('every caller who may not: the same refusal from both forms, and nothing changes', async () => {
  const before = await pg!`SELECT id, name, deleted_at, s3_config, updated_at FROM volumes WHERE org_id = ${ORG} ORDER BY id`;
  const denied: Record<string, number> = {};
  for (const who of [null, 'bogus', 'read', 'sandboxes', 'sandboxRead', 'confinedElsewhere', 'otherOrg', 'otherOrgConfined'] as const) {
    for (const c of CASES) {
      // What this caller may do is compared below, where it may change something.
      const { now, was } = forms(c.op, c.param, c.name, c.serves, A1.id, SBX);
      const o = await call(who, was[0], was[1], {});
      const n = await call(who, now[0], now[1], {});
      expect({ who, c: `${c.op}?${c.param}=${c.name}`, status: n.status, body: blank(n.body) })
        .toEqual({ who, c: `${c.op}?${c.param}=${c.name}`, status: o.status, body: blank(o.body) });
      const forVolume = c.op.includes('/volumes/{v}');
      if (who === null || who === 'bogus') expect(n.status).toBe(401);
      if (who === 'sandboxes' && c.op.includes('/v1/volumes')) expect(n.status).toBe(403);
      if (who === 'sandboxRead' && now[0] !== 'GET') expect(n.status).toBe(403);
      if (who === 'read' && now[0] !== 'GET' ) expect(n.status).toBe(403);
      if (who === 'confinedElsewhere' || who === 'otherOrgConfined') { if (forVolume || c.op.includes('sandboxes')) expect(n.status).toBe(403); }
      if (who === 'otherOrg' && (forVolume || c.op.includes('sandboxes')) && c.name !== 'open') expect(n.status).toBe(404);
      if (n.status >= 400) denied[String(who)] = (denied[String(who)] ?? 0) + 1;
    }
  }
  expect(denied.null).toBe(CASES.length);
  // The other organization opened a volume of its own under that id-shaped name at most: never this one.
  expect(await pg!`SELECT id, name, deleted_at, s3_config, updated_at FROM volumes WHERE org_id = ${ORG} ORDER BY id` as any[]).toEqual(before as any[]);
}, 180_000);

dbTest('a key confined to one volume: its own through both forms, and no way to another by name in the query', async () => {
  expect((await call('confinedHere', 'GET', `/v1/volumes/${A1.id}?view=tags`)).status).toBe(200);
  expect((await call('confinedHere', 'POST', `/v1/volumes/${A1.id}?action=fork`, { name: 'x' })).status).toBe(403);
  for (const tag of [`..%2F..%2F${B.id}`, '..%2F..', `%2e%2e%2f${B.id}`]) {
    const r = await call('confinedHere', 'POST', `/v1/volumes/${A1.id}?action=untag&tag=${tag}`);
    expect([400, 403, 404]).toContain(r.status);
  }
  // ".." would make it DELETE /v1/volumes/<id>: refused, and the volume is still there.
  for (const tag of ['..', '.', '%2e%2e']) {
    const r = await call('full', 'POST', `/v1/volumes/${A1.id}?action=untag&tag=${tag}`);
    expect({ tag, status: r.status, code: r.body.code }).toEqual({ tag, status: 400, code: 'bad_request' });
  }
  expect((await pg!`SELECT count(*)::int AS n FROM volumes WHERE id IN (${A1.id}, ${B.id}) AND deleted_at IS NULL`)[0]!.n).toBe(2);
}, 60_000);

dbTest('a caller who may: the same answer, and the same rows and audit entries left behind', async () => {
  // One volume per form, driven through the same steps.
  const body: Record<string, unknown> = {
    tag: { commit: 'head' }, restore: { to: 'head' }, fork: { name: 'Not A Name!' }, convert: { to: 'shared', dry_run: true }, s3_config: { public_read: true }, redact: {},
    copy: { src: '/a', dst: '/b' }, move: { src: '/a', dst: '/b' }, folder: {}, symlink: { path: '/l', target: 'a' }, attributes: { path: '/a', mode: '0644' },
    attach: {}, create: { name: 'Not A Name!' }, test_source: {}, connect: {},
  };
  let ok = 0;
  for (const c of CASES) {
    const n0 = forms(c.op, c.param, c.name, c.serves, c.name === 'open' ? A1.name : A1.id, SBX), o0 = forms(c.op, c.param, c.name, c.serves, c.name === 'open' ? A2.name : A2.id, SBX);
    const n = await call('full', n0.now[0], n0.now[1], body[c.name] ?? {});
    const o = await call('full', o0.was[0], o0.was[1], body[c.name] ?? {});
    expect({ c: `${c.op}?${c.param}=${c.name}`, status: n.status, body: blank(n.body) }).toEqual({ c: `${c.op}?${c.param}=${c.name}`, status: o.status, body: blank(o.body) });
    if (n.status < 300) ok++;
  }
  // The rest need a host or a bucket, and answer the same refusal without one.
  console.log(`[volume operations] ${ok} of ${CASES.length} succeeded in both forms`);
  expect(ok).toBeGreaterThanOrEqual(18);
  const row = async (v: string) => (await pg!`SELECT s3_config, fs_type, sync_mode, retention, state FROM volumes WHERE id = ${v}`)[0];
  expect(await row(A1.id)).toEqual(await row(A2.id));
  expect((await row(A1.id))!.s3_config).toEqual({ public_read: true });
  const log = async (v: { id: string; name: string }) => (await pg!`SELECT action, resource_type, status, metadata FROM audit_events WHERE org_id = ${ORG} AND resource_id = ${v.id} ORDER BY action, status`).map((r: any) => blank(r));
  // Written in the background: read until both have settled.
  let a = await log(A1), b = await log(A2);
  for (let i = 0; i < 50 && (a.length < 3 || a.length !== b.length); i++) { await Bun.sleep(100); a = await log(A1); b = await log(A2); }
  expect(a.length).toBeGreaterThan(2);
  expect(a).toEqual(b);
}, 120_000);

dbTest('a HEAD, an unknown name and a missing one', async () => {
  expect((await fetch(`http://127.0.0.1:${srv!.port}/v1/volumes/${A1.id}?view=tags`, { method: 'HEAD', headers: { authorization: `Bearer ${keys.full}` } })).status).toBe(200);
  for (const [m, p, says] of [['GET', `/v1/volumes/${A1.id}?view=nope`, 'must be one of'], ['POST', `/v1/volumes/${A1.id}`, 'action is required'],
    ['POST', `/v1/volumes/${A1.id}/files`, 'action is required'], ['GET', `/v1/volumes/${A1.id}?view=commit`, 'needs ref'],
    ['POST', `/v1/sandboxes/${SBX}/volumes/%2Fdata?action=nope`, 'must be one of']] as const) {
    const r = await call('full', m, p, {});
    expect({ p, status: r.status, code: r.body.code }).toEqual({ p, status: 400, code: 'bad_request' });
    expect(r.body.error).toContain(says);
    // Refused for what it asks only once the caller is known.
    expect((await call(null, m, p, {})).status).toBe(401);
  }
}, 30_000);

dbTest('a write counts against the organization\'s write ceiling in either form', async () => {
  const burst = async (method: string, path: string) => {
    await Bun.sleep(4000); // the bucket fills
    const rs = await Promise.all(Array.from({ length: 160 }, () => fetch(`http://127.0.0.1:${srv!.port}${path}`, { method, body: '{}', headers: { authorization: `Bearer ${keys.otherOrg}`, 'content-type': 'application/json' } }).then(async (r) => { await r.text(); return r.status; })));
    return rs.filter((s) => s === 429).length;
  };
  const gone = ulid('vol_');
  const was = await burst('PUT', `/v1/volumes/${gone}/tags/v1`), now = await burst('POST', `/v1/volumes/${gone}?action=tag&tag=v1`);
  expect(was).toBeGreaterThan(0);
  expect(now).toBeGreaterThan(0);
}, 60_000);
