// Vendor-neutral fileService — the native call each op emits.
//
// Drives the REAL fileService with core/dispatch stubbed, so every assertion is
// on the exact native request the service produces: the endpoint it targets
// (find = FILENAME glob, grep = CONTENT search — the pair that is easy to wire
// to the wrong one), the replace body, and the fully composed `sh -c` line the
// exec shims build, which is where the shell quoting lives. sandboxService is
// real apart from resolveFullId, so CompatError keeps its class identity.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { describe, it, expect, beforeEach, mock } from 'bun:test';

type Call = { method: string; path: string; body?: any; query?: any };
const calls: Call[] = [];
// Responses the stubbed dispatcher returns; per-test overridable.
const RAW_OK = { status: 200, bytes: new Uint8Array(), contentType: 'application/octet-stream' };
let respond: (call: Call) => { status: number; body: any } = () => ({ status: 200, body: {} });
let respondRaw: () => { status: number; bytes: Uint8Array; contentType: string } = () => RAW_OK;

mock.module('./dispatch', () => ({
  internalRequest: async (_auth: any, method: string, path: string, body?: any, query?: any) => {
    const call = { method, path, body, query };
    calls.push(call);
    return respond(call);
  },
  internalRequestRaw: async () => respondRaw(),
}));

const actualSvc = await import('./sandboxService');
mock.module('./sandboxService', () => ({
  ...actualSvc,
  resolveFullId: async (_auth: any, id: string) => `sbx_${id}`,
}));

const { CompatError } = actualSvc;
const fs = await import('./fileService');

const auth: any = { role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' };

// The exec line the service handed to the guest (native /exec takes argv).
function execLine(): string {
  const call = calls.find((c) => c.path.endsWith('/exec'));
  return call?.body?.cmd?.[2] ?? '';
}
function execResult(r: { stdout?: string; stderr?: string; exit_code?: number }) {
  return () => ({ status: 200, body: { result: { stdout: '', stderr: '', exit_code: 0, ...r } } });
}

beforeEach(() => {
  calls.length = 0;
  respond = () => ({ status: 200, body: {} });
  respondRaw = () => RAW_OK;
});

describe('fileService search ops', () => {
  it('find hits the FILENAME endpoint and returns matches', async () => {
    respond = () => ({ status: 200, body: { ok: true, matches: ['/w/a.txt'] } });
    const out = await fs.find(auth, 'x', '/w', '*.txt', { max: 10 });
    expect(out).toEqual(['/w/a.txt']);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/sbx_x/files/find');
    expect(calls[0].query).toEqual({ path: '/w', pattern: '*.txt', max: 10 });
  });

  it('grep hits the CONTENT endpoint and returns raw grep lines', async () => {
    respond = () => ({ status: 200, body: { ok: true, lines: ['/w/a.txt:1:hello'] } });
    const out = await fs.grep(auth, 'x', '/w', 'hel+o');
    expect(out).toEqual(['/w/a.txt:1:hello']);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/sbx_x/files/grep');
    expect(calls[0].query).toEqual({ path: '/w', pattern: 'hel+o', max: undefined });
  });

  it('maps a native error status onto CompatError', async () => {
    respond = () => ({ status: 404, body: { error: 'sandbox not found' } });
    await expect(fs.grep(auth, 'x', '/w', 'p')).rejects.toMatchObject({ status: 404, message: 'sandbox not found' });
  });

  it('refuses a partial result: ok:false is a timed-out search, not an empty one', async () => {
    // The guest's `ok` is "did not time out" — a grep that matched nothing still
    // reports ok:true — so ok:false with hits is a truncated answer that must
    // not be handed back as if it were complete.
    respond = () => ({ status: 200, body: { ok: false, lines: ['/w/a.txt:1:partial'] } });
    await expect(fs.grep(auth, 'x', '/', 'p')).rejects.toMatchObject({ status: 504, code: 'search_incomplete' });

    respond = () => ({ status: 200, body: { ok: false, matches: ['/w/a.txt'] } });
    await expect(fs.find(auth, 'x', '/', '*')).rejects.toMatchObject({ status: 504, code: 'search_incomplete' });
  });

  it('an empty but complete result is success, not an error', async () => {
    respond = () => ({ status: 200, body: { ok: true, lines: [] } });
    expect(await fs.grep(auth, 'x', '/w', 'nothing-matches')).toEqual([]);
  });
});

describe('fileService error identity', () => {
  it('preserves the native error code instead of flattening it', async () => {
    respond = () => ({ status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' } });
    // Callers branch on the code; asserting on message text is what rots.
    await expect(fs.listDir(auth, 'x', '/w')).rejects.toMatchObject({ status: 409, code: 'sandbox_not_running' });

    respond = () => ({ status: 404, body: { error: 'no such file or directory', code: 'path_not_found' } });
    await expect(fs.stat(auth, 'x', '/w/missing')).rejects.toMatchObject({ status: 404, code: 'path_not_found' });
  });

  it('falls back to a generic code only when the body carries none', async () => {
    respond = () => ({ status: 500, body: { error: 'write failed' } });
    await expect(fs.mkdir(auth, 'x', '/w')).rejects.toMatchObject({ status: 500, code: 'file_error', message: 'write failed' });
  });

  it('decodes the JSON error body of a failed byte read', async () => {
    // read/write answer bytes on success and JSON on failure; without decoding,
    // both the code and the message of a failed read were lost.
    const bytes = new TextEncoder().encode(JSON.stringify({ error: 'no such file or directory', code: 'path_not_found' }));
    respondRaw = () => ({ status: 404, bytes, contentType: 'application/json' });
    await expect(fs.readFile(auth, 'x', '/w/missing')).rejects.toMatchObject({
      status: 404, code: 'path_not_found', message: 'no such file or directory',
    });
  });

  it('a read that fails for an untagged reason is still a read failure', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ error: 'is a directory' }));
    respondRaw = () => ({ status: 404, bytes, contentType: 'application/json' });
    await expect(fs.readFile(auth, 'x', '/w')).rejects.toMatchObject({ status: 404, code: 'file_read_failed' });
  });

  it('classifies exec-shim failures from what the tool reported', async () => {
    respond = execResult({ exit_code: 1, stderr: "mv: cannot stat '/w/a': No such file or directory" });
    await expect(fs.move(auth, 'x', '/w/a', '/w/b')).rejects.toMatchObject({ code: 'path_not_found' });

    respond = execResult({ exit_code: 1, stderr: "chmod: '/w/a': Permission denied" });
    await expect(fs.setPermissions(auth, 'x', '/w/a', { mode: '0644' })).rejects.toMatchObject({ code: 'permission_denied' });

    respond = execResult({ exit_code: 1, stderr: 'mv: something else entirely' });
    await expect(fs.move(auth, 'x', '/w/a', '/w/b')).rejects.toMatchObject({ code: 'file_error' });
  });

  it('tags a NUL-byte path as an invalid path, not a generic bad request', async () => {
    await expect(fs.move(auth, 'x', '/w/a\0b', '/w/c')).rejects.toMatchObject({ status: 400, code: 'invalid_file_path' });
  });
});

describe('fileService replaceInFiles', () => {
  it('posts path/find/replace with the default glob', async () => {
    respond = () => ({ status: 200, body: { ok: true, stdout: '', stderr: '' } });
    const r = await fs.replaceInFiles(auth, 'x', { path: '/w/a.txt', find: 'foo', replace: 'bar' });
    expect(r).toEqual({ ok: true, stdout: '', stderr: '' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/sbx_x/files/replace');
    expect(calls[0].body).toEqual({ path: '/w/a.txt', find: 'foo', replace: 'bar', glob: '*' });
  });

  it('passes the native stdout/stderr through untouched', async () => {
    // Native runs sed with `2>&1`, so guest-side diagnostics arrive on stdout
    // while ok stays true; the service must not swallow or reinterpret either
    // stream — the caller decides what counts as failure.
    respond = () => ({ status: 200, body: { ok: true, stdout: "sed: can't read /w/a.txt\n", stderr: '' } });
    const r = await fs.replaceInFiles(auth, 'x', { path: '/w/a.txt', find: 'foo', replace: '', glob: '*.txt' });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain("can't read");
    expect(r.stderr).toBe('');
    expect(calls[0].body.glob).toBe('*.txt');
  });
});

describe('fileService replaceInFiles: a failed sed', () => {
  it('is ok:false carrying sed\'s output, not a thrown request failure', async () => {
    // Native answers a failed sed as 422 replace_failed. For the toolbox that is
    // one file's result, so it must not throw like a gone sandbox would.
    respond = () => ({ status: 422, body: { ok: false, code: 'replace_failed', error: 'replace failed: sed: bad', stdout: 'sed: bad\n', stderr: '' } });
    const r = await fs.replaceInFiles(auth, 'x', { path: '/w/a.txt', find: '(', replace: 'x' });
    expect(r).toEqual({ ok: false, stdout: 'sed: bad\n', stderr: '' });
  });

  it('any other error status still throws with its code', async () => {
    respond = () => ({ status: 404, body: { error: 'sandbox not found', code: 'sandbox_not_found' } });
    await expect(fs.replaceInFiles(auth, 'x', { path: '/w/a.txt', find: 'a', replace: 'b' })).rejects.toMatchObject({ status: 404, code: 'sandbox_not_found' });
  });
});

describe('fileService move (exec shim)', () => {
  it('single-quotes both operands and ends option parsing', async () => {
    respond = execResult({});
    await fs.move(auth, 'x', '/w/a b.txt', '/w/-weird name');
    expect(calls[0].path).toBe('/sbx_x/exec');
    expect(execLine()).toBe("mv -- '/w/a b.txt' '/w/-weird name'");
  });

  it('neutralises a quote-escape attempt in a path', async () => {
    respond = execResult({});
    await fs.move(auth, 'x', "/w/x'; rm -rf /; echo '", '/w/dst');
    // The injected `;` stays INSIDE the single-quoted operand: the shell sees
    // one argument, never a second command.
    expect(execLine()).toBe("mv -- '/w/x'\\''; rm -rf /; echo '\\''' '/w/dst'");
  });

  it('rejects an empty operand and a NUL byte without exec\'ing', async () => {
    await expect(fs.move(auth, 'x', '', '/w/dst')).rejects.toMatchObject({ status: 400 });
    await expect(fs.move(auth, 'x', '/w/a\0b', '/w/dst')).rejects.toMatchObject({ status: 400 });
    expect(calls.length).toBe(0);
  });

  it('turns a non-zero exit into a CompatError carrying stderr', async () => {
    respond = execResult({ exit_code: 1, stderr: "mv: cannot stat '/w/a': No such file or directory\n" });
    const err = await fs.move(auth, 'x', '/w/a', '/w/b').catch((e) => e);
    expect(err).toBeInstanceOf(CompatError);
    expect(err.status).toBe(400);
    expect(err.message).toBe("mv: cannot stat '/w/a': No such file or directory");
  });

  it('fails when the exec itself failed with no exit status', async () => {
    // The queued-exec fallback answers 200 with a null result and an error
    // string; exit_code is absent, so an exitCode-only check would read 0 and
    // report a 200 for a move that never ran.
    respond = () => ({ status: 200, body: { result: null, error: 'host agent not responding' } });
    await expect(fs.move(auth, 'x', '/w/a', '/w/b')).rejects.toMatchObject({ status: 400, message: 'host agent not responding' });
  });
});

describe('fileService setPermissions (exec shim)', () => {
  it('runs chmod only when a mode is given', async () => {
    respond = execResult({});
    await fs.setPermissions(auth, 'x', '/w/a b', { mode: '0644' });
    expect(execLine()).toBe("chmod 0644 -- '/w/a b'");
  });

  it('combines owner and group into one chown', async () => {
    respond = execResult({});
    await fs.setPermissions(auth, 'x', '/w/a', { owner: 'app', group: 'staff', mode: '755' });
    expect(execLine()).toBe("chmod 755 -- '/w/a' && chown -- 'app:staff' '/w/a'");
  });

  it('supports group-only and owner-only', async () => {
    respond = execResult({});
    await fs.setPermissions(auth, 'x', '/w/a', { group: 'staff' });
    expect(execLine()).toBe("chown -- ':staff' '/w/a'");

    calls.length = 0;
    await fs.setPermissions(auth, 'x', '/w/a', { owner: 'app' });
    expect(execLine()).toBe("chown -- 'app' '/w/a'");
  });

  it('keeps an option-shaped owner an operand, not a flag', async () => {
    respond = execResult({});
    // Quoting stops shell syntax but not option parsing: `--` must precede the
    // spec or chown would read this as its recursive flag.
    await fs.setPermissions(auth, 'x', '/w/a', { owner: '-R' });
    expect(execLine()).toBe("chown -- '-R' '/w/a'");
  });

  it('rejects a non-octal mode instead of letting chmod reinterpret it', async () => {
    await expect(fs.setPermissions(auth, 'x', '/w/a', { mode: 'u+x' })).rejects.toMatchObject({ status: 400 });
    await expect(fs.setPermissions(auth, 'x', '/w/a', { mode: '0999' })).rejects.toMatchObject({ status: 400 });
    expect(calls.length).toBe(0);
  });

  it('is a no-op when nothing is supplied', async () => {
    await fs.setPermissions(auth, 'x', '/w/a', {});
    expect(calls.length).toBe(0);
  });
});

describe('fileService ownership passthrough', () => {
  it('leaves owner/group undefined when the guest reports none', async () => {
    respond = () => ({ status: 200, body: { ok: true, size: 3, mode: 0o644, is_dir: false, mtime: 1 } });
    const e = await fs.stat(auth, 'x', '/w/a');
    expect(e.owner).toBeUndefined();
    expect(e.group).toBeUndefined();
  });

  it('carries uid/gid through as strings when present', async () => {
    respond = () => ({ status: 200, body: { ok: true, size: 3, mode: 0o644, is_dir: false, uid: 1000, gid: 20 } });
    const e = await fs.stat(auth, 'x', '/w/a');
    expect(e.owner).toBe('1000');
    expect(e.group).toBe('20');
  });

  it('prefers an explicit owner/group over uid/gid in a listing', async () => {
    respond = () => ({ status: 200, body: { ok: true, entries: [{ name: 'a', size: 1, mode: 0o644, is_dir: false, uid: 0, owner: 'app', gid: 0, group: 'staff' }] } });
    const [e] = await fs.listDir(auth, 'x', '/w');
    expect(e.owner).toBe('app');
    expect(e.group).toBe('staff');
  });
});
