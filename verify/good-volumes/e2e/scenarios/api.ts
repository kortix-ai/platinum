// Files and volumes REST API correctness, from the 2026-09-30 prod bug hunt.
// Each scenario is named after the bug it pins. All but the last need no
// sandbox.
import { expectError, type Api } from '../lib/api';
import { type Scenario } from '../lib/harness';
import { snapshot } from '../lib/util';

const reasons = (r: { overwritten?: { path: string; reason: string }[] }) => (r.overwritten ?? []).map((x) => `${x.path}:${x.reason}`).sort();

/** The raw status and body of a request the typed client would reject or reshape. */
async function raw(api: Api, method: string, path: string, o: { body?: unknown; text?: string; query?: Record<string, string>; headers?: Record<string, string>; token?: string } = {}) {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  const res = o.token
    ? await fetch(`${api.http.base}${path}${o.query ? `?${new URLSearchParams(o.query)}` : ''}`, {
      method, headers: { ...headers, ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : o.text,
    })
    : await api.http.fetch(method, path, { body: o.body, raw: o.text, query: o.query, headers });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, headers: res.headers };
}

const copyOntoDir: Scenario = {
  id: 'api-copy-move-onto-dir', title: 'copy/move of a file onto a directory lands inside it and never deletes the tree', tags: ['fast', 'api'],
  async run(ctx) {
    const v = await ctx.volume('cp');
    await ctx.api.write(v.id, '/f.txt', 'F');
    await ctx.api.write(v.id, '/d/x/y.txt', 'Y');
    await ctx.api.write(v.id, '/d/z.txt', 'Z');

    // The bug: overwrite:true replaced /d (and everything in it) with the file and reported nothing.
    const c1 = await ctx.api.copy(v.id, '/f.txt', '/d', { overwrite: true });
    ctx.eq(reasons(c1), [], 'nothing was replaced');
    let s = await snapshot(ctx.api, v.id);
    ctx.eq([s['/d/f.txt'], s['/d/x/y.txt'], s['/d/z.txt'], s['/f.txt']], ['F', 'Y', 'Z', 'F'], 'copy onto a directory puts the file inside it; the tree is intact');

    // A trailing '/' names a directory, created when missing.
    await ctx.api.copy(v.id, '/f.txt', '/e/');
    ctx.eq((await snapshot(ctx.api, v.id))['/e/f.txt'], 'F', 'copy to a missing dir/ creates it and lands inside');
    // The root is a directory too.
    await ctx.api.copy(v.id, '/d/z.txt', '/');
    ctx.eq((await snapshot(ctx.api, v.id))['/z.txt'], 'Z', 'copy to / lands at the root');

    // Replacing a FILE inside the directory is reported.
    await ctx.api.write(v.id, '/f.txt', 'F2');
    const m1 = await ctx.api.move(v.id, '/f.txt', '/d/', { overwrite: true });
    ctx.eq(reasons(m1), ['/d/f.txt:replaced'], 'the replaced file is reported');
    s = await snapshot(ctx.api, v.id);
    ctx.eq([s['/d/f.txt'], s['/f.txt'], s['/d/x/y.txt']], ['F2', undefined, 'Y'], 'move into a directory replaced only the same-named file');

    // A same-named DIRECTORY inside the destination is never removed.
    await ctx.api.write(v.id, '/g.txt', 'G');
    await ctx.api.write(v.id, '/h/g.txt/keep', 'K');
    await expectError(() => ctx.api.copy(v.id, '/g.txt', '/h', { overwrite: true }), 409, 'is_a_directory');
    await expectError(() => ctx.api.move(v.id, '/g.txt', '/h', { overwrite: true }), 409, 'is_a_directory');
    ctx.eq((await snapshot(ctx.api, v.id))['/h/g.txt/keep'], 'K', 'the directory survived both');
    // Without overwrite it is path_exists, as before; a dir/ that is a file is not_a_directory.
    await expectError(() => ctx.api.copy(v.id, '/g.txt', '/d/z.txt'), 409, 'path_exists');
    await expectError(() => ctx.api.copy(v.id, '/g.txt', '/d/z.txt/'), 409, 'not_a_directory');
    // A directory moved into itself is refused.
    await expectError(() => ctx.api.move(v.id, '/d', '/d/x/'), 400, 'bad_request');
    // Non-boolean flags are refused rather than read as false.
    const r = await raw(ctx.api, 'POST', `/v1/volumes/${v.id}/files/copy`, { body: { src: '/g.txt', dst: '/g2.txt', overwrite: 'true' } });
    ctx.eq([r.status, r.body?.code], [400, 'bad_request'], 'overwrite:"true" is a 400');
  },
};

const modeOctal: Scenario = {
  id: 'api-mode-octal', title: 'mode is parsed as octal (755 is rwxr-xr-x, not a sticky decimal) and anything else is a 400', tags: ['fast', 'api'],
  async run(ctx) {
    const v = await ctx.volume('mode');
    for (const [m, want] of [['755', 0o755], ['0755', 0o755], ['0o755', 0o755], ['644', 0o644], ['0600', 0o600]] as const) {
      await ctx.api.write(v.id, `/m-${m}`, 'x', { mode: m });
      ctx.eq((await ctx.api.stat(v.id, `/m-${m}`)).mode & 0o7777, want, `mode=${m} is ${want.toString(8)}`);
    }
    for (const m of ['0999', '0x1ff', '1e3', 'abc', '99999']) {
      await expectError(() => ctx.api.write(v.id, '/bad', 'x', { mode: m }), 400, 'bad_request');
    }
    const plan = (f: Record<string, unknown>) => raw(ctx.api, 'POST', `/v1/volumes/${v.id}/files/upload`, { body: { files: [{ path: '/p', size: 0, blocks: [], ...f }] } });
    for (const [what, f] of [['mode "abc"', { mode: 'abc' }], ['mtime "x"', { mtime: 'x' }], ['size "5"', { size: '5' }], ['size 1e30', { size: 1e30 }]] as const) {
      const r = await plan(f);
      ctx.eq([r.status, r.body?.code], [400, 'bad_request'], `a plan with ${what} is a 400`);
      ctx.check(!/Go struct|volgw\.|UploadFile/.test(String(r.body?.error)), `the ${what} error names no internal type (${r.body?.error})`);
    }
    const empty = await raw(ctx.api, 'POST', `/v1/volumes/${v.id}/files/upload`, { text: '[]', headers: { 'content-type': 'application/json' } });
    ctx.eq(empty.status, 400, 'a plan body of [] is a 400');
  },
};

const volumeRecords: Scenario = {
  id: 'api-volume-records', title: 'PATCH is all-or-nothing, open refuses a different sync_mode, tags a ref shadows are refused', tags: ['fast', 'api'],
  async run(ctx) {
    const v = await ctx.volume('rec', 'git');
    const other = await ctx.volume('rec2', 'git');
    const patch = (body: unknown, text?: string) => raw(ctx.api, 'PATCH', `/v1/volumes/${v.id}`, text !== undefined ? { text, headers: { 'content-type': 'application/json' } } : { body });
    let r = await patch({ sync_mode: 'drive', name: 'bad name!' });
    ctx.eq(r.status, 400, 'an invalid rename is a 400');
    r = await patch({ sync_mode: 'drive', name: other.name });
    ctx.eq([r.status, r.body?.code], [409, 'volume_exists'], 'a taken name is a 409');
    ctx.eq((await ctx.api.getVolume(v.id)).sync_mode, 'git', 'neither refused PATCH changed sync_mode');
    r = await patch(undefined, 'not json');
    ctx.eq(r.status, 400, 'a non-JSON PATCH body is a 400');

    r = await raw(ctx.api, 'PUT', `/v1/volumes/${encodeURIComponent(v.name)}`, { body: { sync_mode: 'drive' } });
    ctx.eq([r.status, r.body?.code, r.body?.sync_mode], [409, 'sync_mode_mismatch', 'git'], 'open with a different sync_mode is a 409 naming the existing mode');
    ctx.eq((await ctx.api.openVolume(v.name)).id, v.id, 'open without sync_mode still opens it');

    r = await raw(ctx.api, 'POST', '/v1/volumes', { body: { name: ctx.name('tmp'), temporary: 'true' } });
    if (r.status < 300 && r.body?.id) ctx.defer(() => ctx.api.deleteVolume(r.body.id, true));
    ctx.eq(r.status, 400, 'temporary:"true" is a 400, not a permanent volume');

    for (const t of ['HEAD', 'Head', 'vc_01M3RPAKBQ6J155Y51S53P3XFY']) {
      await expectError(() => ctx.api.tag(v.id, t), 400, 'bad_request');
    }
    await expectError(() => ctx.api.restore(v.id, 'no-such-ref'), 404, 'commit_not_found');
    await expectError(() => ctx.api.fork(v.id, ctx.name('fk'), 'no-such-ref'), 404, 'commit_not_found');
    await expectError(() => ctx.api.history(v.id, { before: 'garbage' }), 400, 'bad_request');
  },
};

const filesSurface: Scenario = {
  id: 'api-files-surface', title: 'lost+found is hidden, file_count is exact, ranges follow HTTP, list pages stay on one commit', tags: ['fast', 'api'],
  async run(ctx) {
    const v = await ctx.volume('files');
    await ctx.api.write(v.id, '/a.txt', 'hello');
    ctx.check(!(await ctx.api.lsAll(v.id)).some((e) => e.path.startsWith('/lost+found')), 'lost+found is not listed');
    await expectError(() => ctx.api.stat(v.id, '/lost+found'), 404, 'path_not_found');
    await expectError(() => ctx.api.write(v.id, '/lost+found/x', 'x'), 400, 'bad_request');
    await expectError(() => ctx.api.remove(v.id, '/lost+found', true), 400, 'bad_request');
    ctx.eq((await ctx.api.getVolume(v.id)).file_count, 1, 'file_count is the one file written');

    ctx.eq(new TextDecoder().decode((await ctx.api.read(v.id, '/a.txt', { range: 'garbage' })).body), 'hello', 'an unparseable Range is ignored');
    const r = await raw(ctx.api, 'GET', `/v1/volumes/${v.id}/files/content`, { query: { path: '/a.txt' }, headers: { range: 'bytes=100-' } });
    ctx.eq([r.status, r.body?.code, r.headers.get('content-range')], [416, 'range_not_satisfiable', 'bytes */5'], 'a range past the end is a 416 with the size');

    for (const n of ['b', 'c', 'd']) await ctx.api.write(v.id, `/${n}.txt`, n);
    const p1 = await ctx.api.ls(v.id, '/', { limit: 2 });
    ctx.check(p1.next_cursor?.startsWith(`${p1.commit_id}:`), `the cursor carries its commit (${p1.next_cursor})`);
    await ctx.api.move(v.id, '/a.txt', '/zz.txt');
    const p2 = await ctx.api.ls(v.id, '/', { limit: 100, cursor: p1.next_cursor! });
    ctx.eq(p2.commit_id, p1.commit_id, 'page 2 reads the commit page 1 read');
    const all = [...p1.entries, ...p2.entries].map((e) => e.path);
    ctx.eq(all, ['/a.txt', '/b.txt', '/c.txt', '/d.txt'], 'one listing, one commit: no file twice, none missing');
  },
};

/** Needs one sandbox: the create-time boolean, the guest's view of modes, the scoped key's mount-by-path, and a noop commit's head. */
const sandboxSide: Scenario = {
  id: 'api-sandbox-strict', title: 'read_only:"true" is refused, a read_only mount is read-only, modes land in the guest, scoped keys reach mounts by path', tags: ['api', 'guest'],
  async run(ctx) {
    const v = await ctx.volume('sbx');
    const w = await ctx.volume('sbx-ro');
    await ctx.api.write(v.id, '/m755', 'x', { mode: '755' });
    await ctx.api.write(w.id, '/ro.txt', 'ro');

    const bad = await raw(ctx.api, 'POST', '/v1/sandboxes', { body: { template: ctx.template(0), volumes: { '/g': { volume: w.name, read_only: 'true' } } } });
    if (bad.status < 300 && bad.body?.id) ctx.defer(() => ctx.api.deleteSandbox(bad.body.id));
    ctx.eq([bad.status, bad.body?.code], [400, 'bad_request'], 'read_only:"true" at create is a 400, not a read-write mount');

    const s = await ctx.sandbox({ host: 0, volumes: { '/data': { volume: v.name }, '/g': { volume: w.name, read_only: true } } });
    ctx.eq(await s.out('stat -c %a /data/m755'), '755', 'mode=755 is rwxr-xr-x in the guest');
    const ro = await s.sh('echo x > /g/new.txt 2>&1', { allowFail: true });
    ctx.check(ro.exit_code !== 0, 'the read_only:true mount refuses writes');

    // A noop commit after the head moved answers with the head as it is.
    await s.sh('echo one > /data/one.txt && mkdir -p /data/sub && echo s > /data/sub/s.txt && sync');
    const fast = await s.commit('/data');
    ctx.eq(fast.outcome, 'fast', 'the first mount commit is fast');
    ctx.eq((await ctx.api.getVolume(v.id)).file_count, (await ctx.api.lsAll(v.id)).length, 'a mount commit counts the listing, like a gateway commit');
    await ctx.api.write(v.id, '/api.txt', 'api');
    await s.sh('echo two > /data/two.txt && sync');
    await s.commit('/data');
    await ctx.until('the merge lands', async () => (await snapshot(ctx.api, v.id))['/two.txt'] === 'two\n', 30_000, 500);
    ctx.eq((await ctx.api.getVolume(v.id)).file_count, (await ctx.api.lsAll(v.id)).length, 'a merge commit counts the listing');
    const noop = await s.commit('/data');
    ctx.eq(noop.head_commit_id, (await ctx.api.getVolume(v.id)).head_commit_id, 'a noop commit reports the current head');

    // A scoped key addresses a mount by its encoded path.
    const key = await ctx.api.http.json<{ id: string; token: string }>('POST', '/v1/auth/api-keys', {
      body: { name: ctx.name('scoped'), scopes: ['sandboxes:*', 'volumes:*'], expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    });
    ctx.defer(() => ctx.api.http.json('DELETE', `/v1/auth/api-keys/${key.id}`).catch(() => undefined));
    const byPath = await raw(ctx.api, 'GET', `/v1/sandboxes/${s.id}/volumes/%2Fdata`, { token: key.token });
    ctx.eq([byPath.status, byPath.body?.mount_path], [200, '/data'], 'a scoped key reads a mount by path');
    const commitByPath = await raw(ctx.api, 'POST', `/v1/sandboxes/${s.id}/volumes/%2Fdata/commit`, { token: key.token, body: {} });
    ctx.eq(commitByPath.status, 200, 'a scoped key commits a mount by path');
    const miss = await raw(ctx.api, 'GET', `/v1/sandboxes/${s.id}/volumes/%2Fnope`, { token: key.token });
    ctx.eq([miss.status, miss.body?.code], [404, 'mount_not_found'], 'an unknown mount path names the mount');
  },
};

export const apiScenarios: Scenario[] = [copyOntoDir, modeOctal, volumeRecords, filesSurface, sandboxSide];
