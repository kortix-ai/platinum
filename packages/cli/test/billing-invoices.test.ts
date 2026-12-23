// `pt billing invoices` and `invoice-pdf` against a mock API, with the PDF on a second origin as in production.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const PDF = Buffer.from('%PDF-1.7\n\x00\xff\xfe binary\n%%EOF', 'latin1');
const invoice = {
  id: 'in_1abc', number: 'PT-0001\u001b[31m', status: 'paid', amount_due_usd: 50, amount_paid_usd: 49.5, currency: 'usd', type: 'purchase',
  hosted_url: 'https://pay.test/i', pdf_url: 'https://pay.test/i.pdf', issued_at: '2026-12-01T10:00:00.000Z', due_at: null, paid_at: '2026-12-01T10:00:01.000Z',
};
let api: ReturnType<typeof Bun.serve>, files: ReturnType<typeof Bun.serve>;
let asked: string[] = [], fileAuth: (string | null)[] = [];
let dir = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-invoice-'));
  files = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (!p.startsWith('/doc/')) return new Response(null, { status: 404 });
    fileAuth.push(req.headers.get('authorization'));
    return p === '/doc/in_1abc' ? new Response(PDF) : p === '/doc/in_page' ? new Response('<!doctype html>') : new Response('gone', { status: 410 });
  } });
  api = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
    asked.push(`${req.method} ${u.pathname}${u.search}`);
    const id = /^\/v1\/billing\/invoices\/(\w+)\/pdf$/.exec(u.pathname)?.[1];
    if (id === 'in_other') return Response.json({ error: 'invoice not found', code: 'not_found' }, { status: 404 });
    if (id) return Response.redirect(`http://127.0.0.1:${files.port}/doc/${id}`, 302);
    const offset = Number(u.searchParams.get('offset') ?? 0);
    return Response.json({ invoices: [invoice], total: 3, offset, limit: 10, has_more: offset < 2 });
  } });
});
afterAll(() => { api?.stop(true); files?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { asked = []; fileAuth = []; });

async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'billing', ...args, '--api-url', `http://127.0.0.1:${api.port}`], {
    cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

test('invoices lists a page as a table that is safe to print, and says how to get the next', async () => {
  const r = await pt('invoices', '--limit', '1', '--offset', '1');
  expect(asked).toEqual(['GET /v1/billing/invoices?limit=1&offset=1']);
  expect(r.out.trim().split('\n')[1].split(/\s{2,}/)).toEqual(['in_1abc', 'PT-0001?[31m', '2026-12-01', 'purchase', 'paid', '50.00 USD', '49.50 USD']);
  expect([r.code, r.err]).toEqual([0, 'showing 1 of 3; next page: --offset 2\n']);
}, 30_000);

test('invoices -o json leaves out the links that open an invoice for anyone, and the default page asks for nothing special', async () => {
  const r = await pt('invoices', '-o', 'json');
  expect(asked).toEqual(['GET /v1/billing/invoices']);
  const { hosted_url: _page, pdf_url: _pdf, ...row } = invoice;
  expect([JSON.parse(r.out), r.err]).toEqual([{ invoices: [row], total: 3, offset: 0, limit: 10, has_more: true }, '']);
  expect(r.out).not.toContain('pay.test');
}, 30_000);

test('a line that is not clear is refused before anything is asked', async () => {
  for (const flags of [['--limit', '0'], ['--limit', 'all'], ['--offset', 'x'], ['--offset', '1.5'], ['--offset', '-3'], ['--offset', '1', '--offset', '2'], ['--ofset', '1'], ['-offset', '1'], ['in_1abc']]) {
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

test('invoice-pdf writes no file when there is no PDF to write', async () => {
  const before = readdirSync(dir);
  for (const [args, says] of [
    [['in_other'], '(404) invoice not found [not_found]'], [['in_page'], 'in_page has no PDF, so nothing was written'],
    [['in_gone'], '(410)'], [['in_1abc', '--out', ''], '--out needs a value'], [['in_1abc', 'dec.pdf'], 'too many words'], [['in_1abc', '-out', 'x.pdf'], 'write -o on its own'], [['../account'], 'must be 1-128 characters'],
  ] as const) {
    const r = await pt('invoice-pdf', ...args);
    expect([args, r.code, r.err.includes(says)]).toEqual([args, 1, true]);
  }
  expect(readdirSync(dir)).toEqual(before);
  expect(existsSync(join(dir, 'in_page.pdf'))).toBe(false);
}, 30_000);
