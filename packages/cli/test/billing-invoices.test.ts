// `pt billing invoices` and `invoice-pdf` against a mock API, with the PDF on a second origin as in production.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const PDF = Buffer.from('%PDF-1.7\n\x00\xff\xfe binary\n%%EOF', 'latin1');
const invoice = {
  id: 'in_1abc', number: 'PT-0001\u001b[31m', status: 'paid', amount_due_usd: 50, amount_paid_usd: 49.5, currency: 'usd', type: 'purchase',
  hosted_url: 'https://pay.test/i', pdf_url: 'https://pay.test/i.pdf', issued_at: '2026-12-01T10:00:00.000Z', due_at: null, paid_at: '2026-12-01T10:00:01.000Z',
};
let api: ReturnType<typeof Bun.serve>, files: ReturnType<typeof Bun.serve>;
const LONG = 'in_' + 'a1'.repeat(100);   // longer than the CLI's other ids may be
let asked: string[] = [], fileAuth: (string | null)[] = [];
let dir = '', total = 3;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-invoice-'));
  files = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (!p.startsWith('/doc/')) return new Response(null, { status: 404 });
    fileAuth.push(req.headers.get('authorization'));
    const id = p.slice('/doc/'.length);
    if (id === 'in_1abc' || id === LONG) return new Response(PDF);
    if (id === 'in_zipped') return new Response(Bun.gzipSync(PDF), { headers: { 'content-encoding': 'gzip' } });
    // No length is announced for these: one ends as it should, one is a whole PDF with the start of an update after it.
    if (id === 'in_padded' || id === 'in_update') return new Response(new ReadableStream({ async start(c) {
      c.enqueue(PDF); await Bun.sleep(20); c.enqueue(Buffer.from(id === 'in_padded' ? '\r\n\0\0' : '\n7 0 obj\n<< /Length 4')); c.close();
    } }));
    if (id === 'in_trailer') return new Response(Buffer.concat([PDF, Buffer.from('\n% made by x')]));
    if (id === 'in_page') return new Response('<!doctype html>');
    if (id === 'in_part') return new Response(PDF, { status: 206 });
    if (id === 'in_cut') return new Response(PDF.subarray(0, 12));
    return new Response('gone', { status: 410 });
  } });
  api = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
    asked.push(`${req.method} ${u.pathname}${u.search}`);
    const id = /^\/v1\/billing\/invoices\/(\w+)\/pdf$/.exec(u.pathname)?.[1];
    if (id === 'in_other') return Response.json({ error: 'invoice not found', code: 'not_found' }, { status: 404 });
    if (id) return Response.redirect(`http://127.0.0.1:${files.port}/doc/${id}`, 302);
    const offset = Number(u.searchParams.get('offset') ?? 0);
    return Response.json({ invoices: [invoice], total, offset, limit: 10, has_more: offset < total - 1 });
  } });
});
afterAll(() => { api?.stop(true); files?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { total = 3; asked = []; fileAuth = []; });

const pt = (...args: string[]) => pt.in(dir, ...args);
pt.in = async (cwd: string, ...args: string[]) => {
  const p = Bun.spawn([process.execPath, MAIN, 'billing', ...args, '--api-url', `http://127.0.0.1:${api.port}`], {
    cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

test('invoices lists a page as a table that is safe to print, and says how to get the next', async () => {
  const r = await pt('invoices', '--limit', '1', '--offset', '1');
  expect(asked).toEqual(['GET /v1/billing/invoices?limit=1&offset=1']);
  expect(r.out.trim().split('\n')[1].split(/\s{2,}/)).toEqual(['in_1abc', 'PT-0001?[31m', '2026-12-01', 'purchase', 'paid', '50.00 USD', '49.50 USD']);
  expect([r.code, r.err]).toEqual([0, 'showing 1 of 3; next page: --offset 2\n']);
}, 30_000);

test('no next page is offered past the last offset the API takes', async () => {
  total = 200_000;
  const last = await pt('invoices', '--offset', '99999'), end = await pt('invoices', '--offset', '100000');
  expect([last.err, end.err]).toEqual(['showing 1 of 200000; next page: --offset 100000\n', 'showing 1 of 200000\n']);
}, 30_000);

test('invoices -o json leaves out the links that open an invoice for anyone, and the default page asks for nothing special', async () => {
  const r = await pt('invoices', '-o', 'json');
  expect(asked).toEqual(['GET /v1/billing/invoices']);
  const { hosted_url: _page, pdf_url: _pdf, ...row } = invoice;
  expect([JSON.parse(r.out), r.err]).toEqual([{ invoices: [row], total: 3, offset: 0, limit: 10, has_more: true }, '']);
  expect(r.out).not.toContain('pay.test');
}, 30_000);

test('a line that is not clear is refused before anything is asked', async () => {
  for (const flags of [['--limit', '0'], ['--limit', 'all'], ['--offset', 'x'], ['--offset', '1.5'], ['--offset', '-3'], ['--limit', '1e1'], ['--limit', '+5'], ['--limit', '5.'], ['--limit', ' 5'], ['--limit', '101'], ['--offset', '1e2'], ['--offset', '100001'], ['--offset', ''], ['--offset', '1', '--offset', '2'], ['--ofset', '1'], ['-offset', '1'], ['in_1abc']]) {
    const r = await pt('invoices', ...flags);
    expect([flags, r.code]).toEqual([flags, 1]);
  }
  expect(asked).toEqual([]);
}, 30_000);

test('invoice-pdf writes the bytes, and the key does not follow the redirect to the file host', async () => {
  const r = await pt('invoice-pdf', 'in_1abc');
  expect([r.code, r.err]).toEqual([0, '✓ wrote in_1abc.pdf\n']);
  expect(readFileSync(join(dir, 'in_1abc.pdf')).equals(PDF)).toBe(true);
  expect(fileAuth).toEqual([null]);
  const named = await pt('invoice-pdf', 'in_1abc', '--out', 'dec.pdf', '-o', 'json');
  expect(JSON.parse(named.out)).toEqual({ id: 'in_1abc', file: 'dec.pdf', bytes: PDF.length });
  expect(readFileSync(join(dir, 'dec.pdf')).equals(PDF)).toBe(true);
}, 30_000);

test('the file is private, is new, and nothing is followed or replaced to write it', async () => {
  const at = join(dir, 'safe'); mkdirSync(at);
  const target = join(at, 'target'); writeFileSync(target, 'mine');
  symlinkSync(target, join(at, 'in_1abc.pdf')); symlinkSync(join(at, 'nowhere'), join(at, 'dangling.pdf')); mkdirSync(join(at, 'folder'));
  for (const args of [[], ['--out', 'target'], ['--out', 'dangling.pdf'], ['--out', 'folder']]) {
    const r = await pt.in(at, 'invoice-pdf', 'in_1abc', ...args);
    expect([args, r.code, r.err.includes('exists already, so nothing was written'), r.err.includes('--out')]).toEqual([args, 1, true, true]);
  }
  expect([readFileSync(target, 'utf8'), lstatSync(join(at, 'in_1abc.pdf')).isSymbolicLink(), existsSync(join(at, 'nowhere'))]).toEqual(['mine', true, false]);
  const gone = await pt.in(at, 'invoice-pdf', 'in_1abc', '--out', 'no/such/dir.pdf');
  expect([gone.code, gone.err.includes('could not be written: ENOENT')]).toEqual([1, true]);
  expect((await pt.in(at, 'invoice-pdf', 'in_zipped', '--out', 'new.pdf')).code).toBe(0);
  expect([statSync(join(at, 'new.pdf')).mode & 0o777, readFileSync(join(at, 'new.pdf')).equals(PDF)]).toEqual([0o600, true]);
  expect(readdirSync(at).sort()).toEqual(['dangling.pdf', 'folder', 'in_1abc.pdf', 'new.pdf', 'target']);
}, 30_000);

test('a PDF with padding after its end is saved, and so is one of the announced length with more after it', async () => {
  for (const id of ['in_padded', 'in_trailer']) expect([id, (await pt('invoice-pdf', id)).code, existsSync(join(dir, `${id}.pdf`))]).toEqual([id, 0, true]);
}, 30_000);

/** Runs `invoice-pdf` in `cwd` with the name of its temporary file known, and `then` run right after that file is written. */
async function patched(cwd: string, then: string) {
  const preload = join(dir, 'patch.cjs');
  writeFileSync(preload, `const fs = require('node:fs'), { writeFileSync, writeFile } = fs, then = () => { ${then} };
    require('node:crypto').randomUUID = () => 'taken';
    fs.writeFileSync = (...a) => { writeFileSync(...a); then(); };
    fs.writeFile = (...a) => { const done = a.pop(); writeFile(...a, (e) => { then(); setTimeout(() => done(e), 500); }); };`);
  const p = Bun.spawn([process.execPath, '--preload', preload, MAIN, 'billing', 'invoice-pdf', 'in_1abc', '--api-url', `http://127.0.0.1:${api.port}`], {
    cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const err = await new Response(p.stderr).text();
  return { err, code: await p.exited, signal: p.signalCode };
}

test('stopped during the save, it leaves no file and says so in the exit code', async () => {
  const at = join(dir, 'stopped'); mkdirSync(at);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    const r = await patched(at, `process.kill(process.pid, '${signal}')`);
    expect([signal, r.code, r.signal, readdirSync(at)]).toEqual([signal, code, null, []]);
  }
}, 30_000);

test('on Windows, where the mode does nothing, it says that the folder decides who can read the file', async () => {
  const at = join(dir, 'windows'); mkdirSync(at);
  const r = await patched(at, "Object.defineProperty(process, 'platform', { value: 'win32' })");
  expect([r.code, r.err.includes('on Windows the folder decides who can read this file')]).toEqual([0, true]);
  expect((await pt('invoice-pdf', 'in_1abc', '--out', 'here.pdf')).err).toBe('✓ wrote here.pdf\n');
}, 30_000);

test('a temporary file that another run made is left alone', async () => {
  const at = join(dir, 'taken'); mkdirSync(at); writeFileSync(join(at, '.pt-taken.part'), 'theirs');
  expect((await patched(at, '')).code).toBe(1);
  expect([readdirSync(at), readFileSync(join(at, '.pt-taken.part'), 'utf8')]).toEqual([['.pt-taken.part'], 'theirs']);
}, 30_000);

test('an id as long as the API takes is asked for', async () => {
  expect((await pt('invoice-pdf', LONG, '--out', 'long.pdf')).code).toBe(0);
  expect(asked).toEqual([`GET /v1/billing/invoices/${LONG}/pdf`]);
}, 30_000);

test('invoice-pdf writes no file when there is no PDF to write', async () => {
  const before = readdirSync(dir);
  for (const [args, says] of [
    [['in_other'], '(404) invoice not found [not_found]'], [['in_page'], 'in_page has no PDF, so nothing was written'],
    [['in_part'], 'did not arrive whole'], [['in_cut'], 'did not arrive whole'], [['in_update'], 'did not arrive whole'], [['in_1abc', '--out', '-'], 'not to stdout'], [['in_1abc', '--out=-'], 'not to stdout'],
    [['in_gone'], '(410)'], [['in_1abc', '--out', ''], '--out needs a value'], [['in_1abc', 'dec.pdf'], 'too many words'], [['in_1abc', '-out', 'x.pdf'], 'write -o on its own'], [['../account'], 'an invoice id is in_'], [['in_a-b'], 'an invoice id is in_'],
  ] as const) {
    const r = await pt('invoice-pdf', ...args);
    expect([args, r.code, r.err.includes(says)]).toEqual([args, 1, true]);
  }
  expect(readdirSync(dir)).toEqual(before);
  expect(existsSync(join(dir, 'in_page.pdf'))).toBe(false);
}, 30_000);
