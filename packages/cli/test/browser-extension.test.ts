// `pt browser extension …` against a stub API: the routes, the bytes and options an upload sends, what is
// printed, and that a file that cannot be read sends nothing.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BEX = 'bex_01JQXY7Z8Q0000000000000004';
const EXT = {
  id: BEX, name: 'wal\u001b]0;x\u0007let', version: '1.2.0', description: null, chrome_id: 'abcdefghijklmnopabcdefghijklmnop',
  permissions: ['storage', 'debugger'], host_permissions: [], allowed_permissions: ['debugger'],
  restricted_blockers: ['permission debugger'], size_bytes: 2048, unpacked_bytes: 4096, files: 2, sha256: 'ab', created_at: '2026-12-23T00:00:00.000Z',
};
/** The outline of a zip: an entry at the start, `size` bytes in all, and the directory's end record last. */
const zipOf = (size: number) => { const b = Buffer.alloc(size); b.writeUInt32LE(0x04034b50, 0); b[5] = 0xff; b.writeUInt32LE(0x06054b50, size - 22); return b; };
/** A CRX header: its version and the lengths in it, then `rest`. */
const crxOf = (version: number, lens: number[], rest: Uint8Array) => { const b = Buffer.alloc(8 + 4 * lens.length); b.write('Cr24'); b.writeUInt32LE(version, 4); lens.forEach((n, i) => b.writeUInt32LE(n, 8 + 4 * i)); return Buffer.concat([b, rest]); };
const ZIP = zipOf(40);

let server: ReturnType<typeof Bun.serve>, dir = '', zip = '', refuse = false;
const seen: { method: string; path: string; bytes?: number[] }[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-bex-'));
  writeFileSync(zip = join(dir, 'ext.zip'), ZIP);
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ method: req.method, path: u.pathname + u.search, ...(req.method === 'POST' ? { bytes: [...new Uint8Array(await req.arrayBuffer())] } : {}) });
      if (refuse) return Response.json({ error: 'extension: it asks for debugger. Upload it again with allow_permissions=debugger,proxy if you mean it', code: 'extension_permission_refused' }, { status: 400 });
      if (req.method === 'POST') return Response.json(EXT, { status: 201 });
      if (req.method === 'DELETE') return Response.json({ id: BEX, deleted: true });
      return Response.json(u.pathname.endsWith(BEX) ? EXT : { rows: [EXT, { ...EXT, id: 'bex_2', restricted_blockers: [] }], total: 3, has_more: true });
    },
  });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { seen.length = 0; refuse = false; });

async function pt(args: string[], output = 'table'): Promise<{ code: number; out: string; err: string }> {
  // NODE_ENV: under bun test it is `test`, which silences the usage text.
  const p = Bun.spawn([process.execPath, MAIN, 'browser', 'extension', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: output, NODE_ENV: '' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** The command on a real terminal: `answer` is typed once it asks. Everything the terminal showed. */
const TERMINAL = `import os,pty,select,sys
answer=sys.argv[1].encode(); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[2],sys.argv[2:])
out=b''
while select.select([fd],[],[],20)[0]:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if answer and b'[y/N]' in out: os.write(fd,answer); answer=b''
sys.stdout.write(out.decode())`;
async function typed(args: string[], answer: string): Promise<string> {
  const p = Bun.spawn(['python3', '-c', TERMINAL, answer, process.execPath, MAIN, 'browser', 'extension', ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: 'ignore', stdout: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  return await new Response(p.stdout).text();
}

describe('pt browser extension', () => {
  test('upload sends the file as it is, with its name and the permissions it is allowed', async () => {
    const plain = await pt(['upload', zip]);
    const named = await pt(['upload', zip, '--name', 'my wallet', '--allow-permissions', 'debugger,proxy'], 'json');
    expect(seen).toEqual([
      { method: 'POST', path: '/v1/browsers/extensions', bytes: [...ZIP] },
      { method: 'POST', path: '/v1/browsers/extensions?name=my+wallet&allow_permissions=debugger%2Cproxy', bytes: [...ZIP] },
    ]);
    expect([plain.code, plain.out.includes(BEX), plain.out.includes('\u001b')]).toEqual([0, true, false]);
    expect(JSON.parse(named.out)).toEqual(EXT);
  });

  test('a refused permission shows the API\'s message and code, and the flag that allows it', async () => {
    refuse = true;
    const r = await pt(['upload', zip]);
    expect([r.code, r.out]).toEqual([1, '']);
    expect(r.err).toContain('(400) extension: it asks for debugger. Upload it again with allow_permissions=debugger,proxy if you mean it [extension_permission_refused]');
    expect(r.err).toContain('to allow it: --allow-permissions debugger,proxy\n');
    seen.length = 0;
    expect((await pt(['upload', zip, '--allow-permissions', ' privacy , proxy'])).err).toContain('to allow it: --allow-permissions privacy,proxy,debugger\n');
    expect(seen.map((s) => s.path)).toEqual(['/v1/browsers/extensions?allow_permissions=privacy%2Cproxy']);
    for (const v of ['privacy,,proxy', 'privacy,', ' ', 'a b', '$(id)', 'proxy;id']) expect(await pt(['upload', zip, '--allow-permissions', v])).toMatchObject({ code: 1, err: expect.stringContaining('takes permission names') });
    expect(seen).toHaveLength(1);
  }, 30_000);

  test('only a CRX or a zip of at most 10 MiB is read, and nothing else is waited for', async () => {
    const at = (name: string) => join(dir, name);
    symlinkSync(zip, at('link.zip'));
    expect(Bun.spawnSync(['mkfifo', at('pipe.zip')]).exitCode).toBe(0);
    writeFileSync(at('text.zip'), 'hello'); writeFileSync(at('empty.zip'), '');
    writeFileSync(at('big.zip'), zipOf(10 * 1024 * 1024 + 1)); writeFileSync(at('most.zip'), zipOf(10 * 1024 * 1024));
    const taken: [string, Uint8Array][] = [['v3.crx', crxOf(3, [5], Buffer.concat([Buffer.alloc(5), ZIP]))], ['v2.crx', crxOf(2, [3, 4], Buffer.concat([Buffer.alloc(7), ZIP]))]];
    const shapeless: [string, Uint8Array | string][] = [
      ['pkg.zip', 'PKG_CONFIG_PATH=/usr/lib/pkgconfig and more text'], ['cut.zip', zipOf(400).subarray(0, 300)], ['end.zip', zipOf(40).subarray(18)], ['four.crx', 'Cr24'],
      ['v4.crx', crxOf(4, [0], ZIP)], ['long.crx', crxOf(3, [0xffffffff], ZIP)], ['nozip.crx', crxOf(3, [5], Buffer.alloc(60))], ['wide.crx', crxOf(3, [524289], Buffer.concat([Buffer.alloc(524289), ZIP]))],
    ];
    for (const [name, data] of [...taken, ...shapeless]) writeFileSync(at(name), data);
    const refused: [string, string][] = [
      [at('none.zip'), 'no such file'], [dir, 'zip the folder'], [at('link.zip'), 'symbolic link'], [at('pipe.zip'), 'it is not a file'], ['/dev/zero', 'it is not a file'],
      [at('big.zip'), 'over 10 MiB'], [at('text.zip'), 'not a CRX or a zip'], [at('empty.zip'), 'not a CRX or a zip'],
      ...shapeless.map(([name]): [string, string] => [at(name), 'not a CRX or a zip']),
    ];
    const got = await Promise.all(refused.map(async ([path, says]) => { const r = await pt(['upload', path]); return [path, r.code, r.err.includes(says) ? says : r.err]; }));
    expect(got).toEqual(refused.map(([path, says]) => [path, 1, says]));
    expect(seen).toEqual([]);
    for (const name of ['most.zip', 'v3.crx', 'v2.crx']) expect((await pt(['upload', at(name)])).code).toBe(0);
    expect(seen.map((s) => s.bytes?.length)).toEqual([10 * 1024 * 1024, ...taken.map(([, data]) => data.length)]);
  }, 30_000);

  test('rm says what the delete does and asks; without a terminal it needs --yes', async () => {
    const said = 'can no longer load a sealed profile or save into one';
    const alone = await pt(['rm', BEX]);
    expect([alone.code, alone.err.includes('pass --yes'), seen]).toEqual([1, true, []]);
    expect((await pt(['rm', '--help'])).out.replace(/\s+/g, ' ')).toContain(said);
    const no = await typed(['rm', BEX], 'n\r');
    expect(no).toContain(said);
    expect([no.includes('nothing changed'), seen]).toEqual([true, []]);
    expect(await typed(['rm', BEX], 'y\r')).toContain(`deleted ${BEX}`);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`DELETE /v1/browsers/extensions/${BEX}`]);
  }, 30_000);

  test('a line that is not read whole sends nothing', async () => {
    const refused: [string[], string][] = [
      [['rm', BEX, '-dry-run'], 'unknown flag -d'], [['rm', BEX, '--dry-run'], 'unknown flag --dry-run'], [['rm', BEX, 'bex_2'], 'too many words'],
      [['rm'], 'ID is missing'], [['rm', BEX, '--quiet=maybe'], '--quiet is on or off'], [['rm', BEX, '-o', 'xml'], '--output is not table, json or yaml'],
      [['upload', zip, '--allow-permission', 'debugger'], 'unknown flag --allow-permission'], [['upload', zip, '--name'], '--name needs a value'],
      [['upload', zip, '--name', 'a', '--name', 'b'], 'more than once'], [['upload', zip, 'my', 'wallet'], 'too many words'], [['--debug', 'rm', BEX], 'wrong place'],
      [['list', '--limit', '1e2'], '--limit must be a whole number'], [['list', '--offset=-1'], '--offset must be a whole number'], [['list', '--limt', '5'], 'unknown flag --limt'],
      [['list', '--limit', '0'], '--limit must be a whole number from 1 to 200'], [['list', '--limit', '201'], 'from 1 to 200'], [['rm', BEX, '--yes=no'], '--yes is on or off'], [['rm', BEX, '--yes', '--forse'], 'unknown flag --forse'],
      [['remove', BEX], 'unknown command "remove" for "pt browser extension"'],
    ];
    const got = await Promise.all(refused.map(async ([args, says]) => { const r = await pt(args); return [args, r.code, r.err.includes(says) ? says : r.err]; }));
    expect(got).toEqual(refused.map(([args, says]) => [args, 1, says]));
    expect((await pt(['rm', BEX, '--help'])).out).toContain('USAGE');
    expect(seen).toEqual([]);
  }, 30_000);

  test('list says which extensions a restricted browser takes, and how to see the next page', async () => {
    const r = await pt(['list', '--limit', '2', '--offset', '0']);
    expect(seen).toEqual([{ method: 'GET', path: '/v1/browsers/extensions?limit=2&offset=0' }]);
    const [head, first, second] = r.out.split('\n');
    expect(head).toContain('RESTRICTED BROWSERS');
    expect(first).toMatch(new RegExp(`^${BEX} .*refuse it .*2\\.0 KiB`));
    expect(second).toMatch(/^bex_2 .*take it/);
    expect(r.out).not.toContain('\u001b');
    expect(r.err).toContain('showing 2 of 3; next page: --offset 2');
    expect(JSON.parse((await pt(['ls'], 'json')).out)).toMatchObject({ total: 3, has_more: true });
  });

  test('get and rm hit their routes, and an id that is a path is refused', async () => {
    expect((await pt(['get', BEX])).out).toContain('permission debugger');
    expect((await pt(['rm', BEX, '--yes'])).err).toContain(`deleted ${BEX}`);
    expect(JSON.parse((await pt(['rm', BEX, '-y'], 'json')).out)).toEqual({ id: BEX, deleted: true });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET /v1/browsers/extensions/${BEX}`, ...Array(2).fill(`DELETE /v1/browsers/extensions/${BEX}`)]);
    seen.length = 0;
    expect([(await pt(['rm', '../profiles/x', '--yes'])).code, seen]).toEqual([1, []]);
  });
});
