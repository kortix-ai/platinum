// Daytona toolbox filesystem routes.
//
// Drives the REAL /toolbox/:id/files* handlers with auth + the neutral
// fileService mocked (no DB, no vsock). Covers:
//   • bulk-download hardening — the input caps (path count, non-string paths),
//     the cumulative 128 MiB byte cap, and a round-trip through a real multipart
//     parser proving the streamed wire format is byte-compatible with the busboy
//     parser on the client side;
//   • find (CONTENT grep → Match[]) vs search (FILENAME glob → { files }),
//     including the `file:line:content` parse when the path or the content
//     itself contains a colon;
//   • replace fan-out (one result per input file, per-file errors, caps);
//   • the upload / upload-v2 alias;
//   • move + permissions request validation;
//   • FileInfo ownership (unknown, not an invented 'root').
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// module stubs here never leak into a sibling suite.

import { describe, it, expect, mock, beforeEach } from 'bun:test';

// Auth middleware: accept any request with a fixed org context.
mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

// Controllable fileService. sandboxService (and its real CompatError) stays
// untouched so the handlers' `instanceof CompatError` holds.
const { CompatError } = await import('../core/sandboxService');

let fileBytes: Record<string, Uint8Array> = {};
const readCalls: string[] = [];
let grepLines: string[] = [];
let findMatches: string[] = [];
// Per-path replace outcome: a result object, or an Error to throw.
let replaceOutcomes: Record<string, { ok: boolean; stdout: string; stderr: string } | Error> = {};
let statEntry: any = { name: 'x', isDir: false, size: 1, mode: 0o644, mtimeMs: 0 };
const writes: Array<{ path: string; data: Uint8Array | string }> = [];
const grepCalls: Array<{ path: string; pattern: string }> = [];
const findCalls: Array<{ path: string; pattern: string }> = [];
const replaceCalls: Array<{ path: string; find: string; replace: string }> = [];
const moveCalls: Array<{ source: string; destination: string }> = [];
const permCalls: Array<{ path: string; opts: any }> = [];

mock.module('../core/fileService', () => ({
  readFile: async (_auth: any, _id: string, path: string) => {
    readCalls.push(path);
    const b = fileBytes[path];
    if (b == null) throw new Error(`no mock bytes for ${path}`);
    return b;
  },
  writeFile: async (_auth: any, _id: string, path: string, data: Uint8Array | string) => { writes.push({ path, data }); },
  // An Error assigned to statEntry is thrown, so a test can drive the error path.
  stat: async () => { if (statEntry instanceof Error) throw statEntry; return statEntry; },
  grep: async (_auth: any, _id: string, path: string, pattern: string) => { grepCalls.push({ path, pattern }); return grepLines; },
  find: async (_auth: any, _id: string, path: string, pattern: string) => { findCalls.push({ path, pattern }); return findMatches; },
  replaceInFiles: async (_auth: any, _id: string, o: { path: string; find: string; replace: string }) => {
    replaceCalls.push({ path: o.path, find: o.find, replace: o.replace });
    const outcome = replaceOutcomes[o.path] ?? { ok: true, stdout: '', stderr: '' };
    if (outcome instanceof Error) throw outcome;
    return outcome;
  },
  move: async (_auth: any, _id: string, source: string, destination: string) => { moveCalls.push({ source, destination }); },
  setPermissions: async (_auth: any, _id: string, path: string, opts: any) => { permCalls.push({ path, opts }); },
}));

const { daytonaToolboxRoute, parseGrepMatch } = await import('./toolbox');

beforeEach(() => {
  fileBytes = {};
  readCalls.length = 0;
  grepLines = [];
  findMatches = [];
  replaceOutcomes = {};
  statEntry = { name: 'x', isDir: false, size: 1, mode: 0o644, mtimeMs: 0 };
  writes.length = 0;
  grepCalls.length = 0;
  findCalls.length = 0;
  replaceCalls.length = 0;
  moveCalls.length = 0;
  permCalls.length = 0;
});

function bulkDownload(paths: unknown) {
  return daytonaToolboxRoute.request('/sbx_1/files/bulk-download', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paths }),
  });
}

describe('daytona toolbox bulk-download hardening', () => {
  it('rejects >64 paths with 400', async () => {
    fileBytes = {};
    readCalls.length = 0;
    const paths = Array.from({ length: 65 }, (_, i) => `/f${i}`);
    const res = await bulkDownload(paths);
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.message).toBe('too many paths; max 64');
    // The cap is enforced before any read.
    expect(readCalls.length).toBe(0);
  });

  it('rejects a non-string path with 400 before any read', async () => {
    fileBytes = { '/a': new Uint8Array([1]) };
    readCalls.length = 0;
    const res = await bulkDownload(['/a', 123]);
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(body.message).toBe('path must be a string');
    expect(readCalls.length).toBe(0);
  });

  it('aborts with 413 when cumulative bytes exceed 128 MiB', async () => {
    const chunk = 45 * 1024 * 1024; // 3 × 45 MiB = 135 MiB > 128 MiB
    fileBytes = {
      '/big0': new Uint8Array(chunk),
      '/big1': new Uint8Array(chunk),
      '/big2': new Uint8Array(chunk),
    };
    readCalls.length = 0;
    const res = await bulkDownload(['/big0', '/big1', '/big2']);
    expect(res.status).toBe(413);
    const body: any = await res.json();
    expect(body.code).toBe('result_too_large');
  });

  it('streams a multipart body that parses back to the input files', async () => {
    const hello = new TextEncoder().encode('hello world');
    const bin = new Uint8Array([0, 1, 2, 253, 254, 255]); // binary — must survive byte-exact
    fileBytes = { '/a.txt': hello, '/b.bin': bin };
    readCalls.length = 0;

    const res = await bulkDownload(['/a.txt', '/b.bin']);
    expect(res.status).toBe(200);

    const ct = res.headers.get('content-type') ?? '';
    expect(ct).toMatch(/^multipart\/form-data; boundary=pt-/);
    const boundary = ct.split('boundary=')[1];

    const bodyBuf = await res.arrayBuffer();

    // Explicit wire-format assertion: exact part header + closing boundary bytes.
    // latin1 preserves bytes 0-255 1:1, so substring checks are byte-accurate.
    const raw = new TextDecoder('latin1' as any).decode(bodyBuf);
    expect(raw.startsWith(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="/a.txt"\r\n` +
      `Content-Type: application/octet-stream\r\nContent-Length: 11\r\n\r\n`,
    )).toBe(true);
    expect(raw.endsWith(`--${boundary}--\r\n`)).toBe(true);

    // BYTE-EXACTNESS is the property that actually matters, and it is asserted
    // here directly on the wire rather than through a parser. `bin` deliberately
    // contains 0x00 and 0xFD-0xFF: a writer that treated the body as text (or
    // ran it through a UTF-8 round-trip) would mangle exactly those bytes.
    const binStart = raw.indexOf(`filename="/b.bin"`);
    expect(binStart).toBeGreaterThan(0);
    const bodyStart = raw.indexOf('\r\n\r\n', binStart) + 4;
    const onWire = Uint8Array.from(
      raw.slice(bodyStart, bodyStart + bin.length), (c) => c.charCodeAt(0));
    expect(onWire).toEqual(bin);                       // all 6 bytes, unmangled
    expect(raw.slice(bodyStart + bin.length, bodyStart + bin.length + 2)).toBe('\r\n');

    // And it parses through a real multipart parser.
    //
    // The parsed payload is deliberately NUL-FREE. Bun 1.3.9's Request.formData()
    // silently drops the filename AND the entire body of any part whose content
    // contains a 0x00 byte — verified against hand-written, spec-correct
    // multipart, so it is the parser and not this writer:
    //     two text parts                 -> /a.txt(11) /b.txt(6)
    //     text + binary containing NUL   -> /a.txt(11) NONAME(0)
    //     text + same binary without NUL -> /a.txt(11) /b.bin(5)
    // Asserting the NUL payload through that parser tests Bun, not us, and fails
    // for a reason we cannot fix. The byte-exact check above covers the NUL case;
    // this covers "a real parser can read what we emit".
    const parseable = new Uint8Array([1, 2, 253, 254, 255]);
    fileBytes = { '/a.txt': hello, '/c.bin': parseable };
    const res2 = await bulkDownload(['/a.txt', '/c.bin']);
    const ct2 = res2.headers.get('content-type') ?? '';
    const form = await new Request('http://x/', {
      method: 'POST',
      headers: { 'content-type': ct2 },
      body: await res2.arrayBuffer(),
    }).formData();
    const files = form.getAll('file') as File[];
    expect(files.length).toBe(2);
    expect(files[0].name).toBe('/a.txt');
    expect(new Uint8Array(await files[0].arrayBuffer())).toEqual(hello);
    expect(files[1].name).toBe('/c.bin');
    expect(new Uint8Array(await files[1].arrayBuffer())).toEqual(parseable);
  });
});

describe('grep line parse', () => {
  it('splits file:line:content and keeps colons in the content', () => {
    expect(parseGrepMatch('/w/a.txt:7:time is 12:30 now'))
      .toEqual({ file: '/w/a.txt', line: 7, content: 'time is 12:30 now' });
  });

  it('handles a path that itself contains a colon', () => {
    expect(parseGrepMatch('/w/od:d/b.txt:12:hit'))
      .toEqual({ file: '/w/od:d/b.txt', line: 12, content: 'hit' });
  });

  it('does not treat a colon inside the searched root as a separator', () => {
    // Without the anchor the digits in `10` would read as the line number.
    expect(parseGrepMatch('/w/10:30/b.txt:12:hit', '/w/10:30'))
      .toEqual({ file: '/w/10:30/b.txt', line: 12, content: 'hit' });
    // Single-file grep: the whole path is the anchor.
    expect(parseGrepMatch('/w/2026-08-01T10:30:00.log:42:ERR', '/w/2026-08-01T10:30:00.log'))
      .toEqual({ file: '/w/2026-08-01T10:30:00.log', line: 42, content: 'ERR' });
  });

  it('keeps an empty content and a content that is only a colon', () => {
    expect(parseGrepMatch('/w/a.txt:3:')).toEqual({ file: '/w/a.txt', line: 3, content: '' });
    expect(parseGrepMatch('/w/a.txt:3::')).toEqual({ file: '/w/a.txt', line: 3, content: ':' });
  });

  it('drops unparseable lines instead of fabricating a match', () => {
    expect(parseGrepMatch('no colons at all')).toBeNull();
    expect(parseGrepMatch('/w/a.txt:nine:content')).toBeNull();
    expect(parseGrepMatch('/w/a.txt:12')).toBeNull();
    expect(parseGrepMatch(':5:leading colon means no file')).toBeNull();
    expect(parseGrepMatch('')).toBeNull();
  });
});

describe('daytona toolbox find vs search', () => {
  it('find is a CONTENT grep returning parsed Match[]', async () => {
    grepLines = [
      '/w/a.txt:1:hello',
      '/w/a.txt:7:time is 12:30 now',   // content contains a colon
      '/w/od:d/b.txt:12:colon in path', // path contains a colon
      'garbage-no-colons',              // dropped, not emitted as a match
      '/w/c.txt:notanumber:x',          // dropped
    ];
    // `hel+o` is an ERE (the native route greps with -E), percent-encoded the
    // way the client sends it — a bare '+' would decode to a space.
    const res = await daytonaToolboxRoute.request('/sbx_1/files/find?path=/w&pattern=hel%2Bo');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { file: '/w/a.txt', line: 1, content: 'hello' },
      { file: '/w/a.txt', line: 7, content: 'time is 12:30 now' },
      { file: '/w/od:d/b.txt', line: 12, content: 'colon in path' },
    ]);
    // It greps; it must NOT fall back to the filename search.
    expect(grepCalls).toEqual([{ path: '/w', pattern: 'hel+o' }]);
    expect(findCalls.length).toBe(0);
  });

  it('find requires a pattern', async () => {
    const res = await daytonaToolboxRoute.request('/sbx_1/files/find?path=/w');
    expect(res.status).toBe(400);
    expect((await res.json() as any).message).toBe('pattern required');
    expect(grepCalls.length).toBe(0);
  });

  it('search is a FILENAME glob returning { files } — a different shape from find', async () => {
    findMatches = ['/w/a.txt', '/w/sub/b.txt'];
    grepLines = ['/w/a.txt:1:hello'];

    const search = await daytonaToolboxRoute.request('/sbx_1/files/search?path=/w&pattern=*.txt');
    expect(search.status).toBe(200);
    const searchBody: any = await search.json();
    expect(searchBody).toEqual({ files: ['/w/a.txt', '/w/sub/b.txt'] });
    expect(findCalls).toEqual([{ path: '/w', pattern: '*.txt' }]);

    // …and the two shapes stay distinct: find is a bare Match[], search is an
    // object with a `files` array of plain strings.
    const find = await daytonaToolboxRoute.request('/sbx_1/files/find?path=/w&pattern=hello');
    const findBody: any = await find.json();
    expect(Array.isArray(findBody)).toBe(true);
    expect(Array.isArray(searchBody)).toBe(false);
    expect(typeof findBody[0]).toBe('object');
    expect(typeof searchBody.files[0]).toBe('string');
  });
});

describe('daytona toolbox replace', () => {
  function replace(body: unknown) {
    return daytonaToolboxRoute.request('/sbx_1/files/replace', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('returns one ReplaceResult per input file, in order', async () => {
    const res = await replace({ files: ['/a.txt', '/b.txt'], pattern: 'foo', newValue: 'bar' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { file: '/a.txt', success: true },
      { file: '/b.txt', success: true },
    ]);
    // One native call per file, each scoped to that file.
    expect(replaceCalls).toEqual([
      { path: '/a.txt', find: 'foo', replace: 'bar' },
      { path: '/b.txt', find: 'foo', replace: 'bar' },
    ]);
  });

  it('reports a per-file failure without failing the batch', async () => {
    // The native route runs sed with `2>&1`: diagnostics come back on STDOUT
    // with ok:true, so a handler that only inspected stderr would call this a
    // success. This is the shape a real failed edit has.
    replaceOutcomes = {
      '/bad.txt': { ok: true, stdout: "sed: can't read /bad.txt: No such file\n", stderr: '' },
    };
    const res = await replace({ files: ['/a.txt', '/bad.txt'], pattern: 'foo', newValue: '' });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body[0]).toEqual({ file: '/a.txt', success: true });
    expect(body[1].success).toBe(false);
    expect(body[1].error).toContain("can't read");
  });

  it('treats a guest timeout (ok:false, no output) as a failure', async () => {
    replaceOutcomes = { '/slow.txt': { ok: false, stdout: '', stderr: '' } };
    const res = await replace({ files: ['/slow.txt'], pattern: 'foo', newValue: 'bar' });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body[0]).toEqual({ file: '/slow.txt', success: false, error: 'replace timed out' });
  });

  it('edits each distinct file once but still answers per input entry', async () => {
    const res = await replace({ files: ['/a.txt', '/b.txt', '/a.txt'], pattern: 'foo', newValue: 'bar' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { file: '/a.txt', success: true },
      { file: '/b.txt', success: true },
      { file: '/a.txt', success: true },
    ]);
    // Two concurrent sed passes over one file would lose one of them.
    expect(replaceCalls.map((r) => r.path)).toEqual(['/a.txt', '/b.txt']);
  });

  it('rejects a null body with 400, not a 500', async () => {
    const res = await daytonaToolboxRoute.request('/sbx_1/files/replace', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    });
    expect(res.status).toBe(400);
    expect(replaceCalls.length).toBe(0);
  });

  it('surfaces the real status when every file fails the same way', async () => {
    replaceOutcomes = {
      '/a.txt': new CompatError(404, 'sandbox not found', 'not_found'),
      '/b.txt': new CompatError(404, 'sandbox not found', 'not_found'),
    };
    const res = await replace({ files: ['/a.txt', '/b.txt'], pattern: 'foo', newValue: 'bar' });
    expect(res.status).toBe(404);
    expect((await res.json() as any).message).toBe('sandbox not found');
  });

  it('caps the file list and requires a pattern', async () => {
    const many = await replace({ files: Array.from({ length: 65 }, (_, i) => `/f${i}`), pattern: 'x', newValue: 'y' });
    expect(many.status).toBe(400);
    expect((await many.json() as any).message).toBe('too many files; max 64');

    const noPattern = await replace({ files: ['/a.txt'], newValue: 'y' });
    expect(noPattern.status).toBe(400);
    expect((await noPattern.json() as any).message).toBe('pattern required');

    const noFiles = await replace({ pattern: 'x', newValue: 'y' });
    expect(noFiles.status).toBe(400);

    expect(replaceCalls.length).toBe(0);
  });
});

describe('daytona toolbox upload', () => {
  function upload(route: string) {
    const form = new FormData();
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'x.bin'));
    return daytonaToolboxRoute.request(`/sbx_1/files/${route}?path=/w/x.bin`, { method: 'POST', body: form });
  }

  it('upload-v2 is wired to the same handler as upload', async () => {
    const v1 = await upload('upload');
    expect(v1.status).toBe(200);
    const v2 = await upload('upload-v2');
    expect(v2.status).toBe(200);

    expect(writes.length).toBe(2);
    expect(writes[0].path).toBe('/w/x.bin');
    expect(writes[1].path).toBe('/w/x.bin');
    expect(writes[1].data).toEqual(writes[0].data);
    expect(writes[1].data).toEqual(new Uint8Array([1, 2, 3]));

    // upload-v2 declares a required UploadedFile { name, path, type } response.
    const body: any = await v2.json();
    expect(body).toEqual({ name: 'x.bin', path: '/w/x.bin', type: 'file' });
    expect(await v1.json()).toEqual(body);
  });

  it('accepts a raw (non-multipart) body on both routes', async () => {
    const res = await daytonaToolboxRoute.request('/sbx_1/files/upload-v2?path=/w/raw.txt', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array([9, 9]),
    });
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ path: '/w/raw.txt', data: new Uint8Array([9, 9]) }]);
  });

  it('refuses a multipart body with no file part instead of writing an empty file', async () => {
    const form = new FormData();
    form.set('notafile', 'x');
    const res = await daytonaToolboxRoute.request('/sbx_1/files/upload-v2?path=/w/x.bin', { method: 'POST', body: form });
    expect(res.status).toBe(400);
    expect(writes.length).toBe(0);
  });
});

describe('daytona toolbox move + permissions', () => {
  it('move requires both operands and forwards them', async () => {
    const missing = await daytonaToolboxRoute.request('/sbx_1/files/move?source=/a', { method: 'POST' });
    expect(missing.status).toBe(400);
    expect(moveCalls.length).toBe(0);

    const ok = await daytonaToolboxRoute.request('/sbx_1/files/move?source=/a%20b&destination=/c', { method: 'POST' });
    expect(ok.status).toBe(200);
    expect(moveCalls).toEqual([{ source: '/a b', destination: '/c' }]);
  });

  it('permissions forwards only the supplied fields', async () => {
    const res = await daytonaToolboxRoute.request('/sbx_1/files/permissions?path=/a&mode=0644', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(permCalls).toEqual([{ path: '/a', opts: { owner: undefined, group: undefined, mode: '0644' } }]);

    const noPath = await daytonaToolboxRoute.request('/sbx_1/files/permissions?mode=0644', { method: 'POST' });
    expect(noPath.status).toBe(400);
    expect(permCalls.length).toBe(1);
  });
});

describe('daytona toolbox error codes', () => {
  // The client sorts errors into typed exception classes by code, so a flattened
  // code means `catch (e instanceof <specific>Error)` silently never matches.
  it('translates the codes with a clean equivalent', async () => {
    const cases: Array<[any, string]> = [
      [new CompatError(404, 'no such file or directory', 'path_not_found'), 'FILE_NOT_FOUND'],
      [new CompatError(400, "chmod: '/w/a': Permission denied", 'permission_denied'), 'FILE_ACCESS_DENIED'],
      [new CompatError(400, 'path contains .. segment', 'bad_request'), 'INVALID_FILE_PATH'],
      [new CompatError(400, 'source contains NUL byte', 'invalid_file_path'), 'INVALID_FILE_PATH'],
      [new CompatError(404, 'is a directory', 'file_read_failed'), 'FILE_READ_FAILED'],
    ];
    for (const [thrown, expected] of cases) {
      statEntry = thrown; // an Error here makes the fs.stat stub throw it
      const res = await daytonaToolboxRoute.request('/sbx_1/files/info?path=/w/x');
      expect(await res.json()).toMatchObject({ code: expected, statusCode: thrown.status });
    }
  });

  it('passes a code it has no mapping for through unchanged', async () => {
    statEntry = new CompatError(409, 'sandbox not running', 'sandbox_not_running');
    const res = await daytonaToolboxRoute.request('/sbx_1/files/info?path=/w/x');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'sandbox_not_running' });
  });
});

describe('daytona toolbox FileInfo ownership', () => {
  it('reports unknown ownership rather than claiming root', async () => {
    statEntry = { name: 'x', isDir: false, size: 3, mode: 0o640, mtimeMs: 0 };
    const res = await daytonaToolboxRoute.request('/sbx_1/files/info?path=/w/x');
    const body: any = await res.json();
    expect(body.owner).toBe('');
    expect(body.group).toBe('');
    expect(body.permissions).toBe('640');
  });

  it('passes ownership through when the guest reports it', async () => {
    statEntry = { name: 'x', isDir: false, size: 3, mode: 0o644, mtimeMs: 0, owner: '1000', group: 'staff' };
    const res = await daytonaToolboxRoute.request('/sbx_1/files/info?path=/w/x');
    const body: any = await res.json();
    expect(body.owner).toBe('1000');
    expect(body.group).toBe('staff');
  });
});
