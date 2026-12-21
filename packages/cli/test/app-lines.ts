// Runs lines after `pt` against a local API and says what came of each, in one string. Not a test file:
// app-invocations.test.ts compares it with what the same lines did before `pt app` was read strictly.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The CLI to run: PT_MAIN is another checkout's src/main.ts, to compare with. */
const MAIN = process.env.PT_MAIN ?? join(import.meta.dir, '..', 'src', 'main.ts');

/** A body with its keys in order: which one was set first says nothing. */
const sorted = (v: any): any => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/**
 * What each line did, its URL written as `URL`: its exit code, then `help` and what the usage is of, or the requests it made and why it failed. Eight at a time. The API
 * tells the lines apart by the path its URL starts with; `URL` in a line stands for that URL.
 */
export async function outcomes(lines: readonly (readonly string[])[]): Promise<{ did: string; err: string }[]> {
  const seen: string[][] = lines.map(() => []);
  const server = Bun.serve({ port: 0, async fetch(req) {
    const u = new URL(req.url), [, n, path] = /^\/case(\d+)(\/.*)$/.exec(u.pathname) ?? [];
    if (!path) return new Response('');   // something on the machine that looks at every port that opens
    const raw = path === '/upload' ? '' : await req.text(), at = `http://127.0.0.1:${server.port}/case${n}`;
    seen[+n!]!.push(`${req.method} ${path}${raw && raw !== '{}' ? ` ${JSON.stringify(sorted(JSON.parse(raw)))}` : ''}`);
    const deployment = { id: 'dpl_1', seq: 4, status: 'queued' };
    if (path.endsWith('/logs')) return Response.json({ text: '', cursor: 0, done: true });
    if (path.endsWith('/dpl_1')) return Response.json({ ...deployment, status: 'live' });
    if (path.endsWith('/presign')) return Response.json({ context_s3_key: 'k', upload_url: `${at}/upload` });
    if (req.method === 'GET') return Response.json(path === '/v1/apps' ? [] : { id: 'app_1', runtime_env: {} });
    return Response.json({ id: 'app_1', slug: 'shop', deployment });
  } });
  const dir = mkdtempSync(join(tmpdir(), 'pt-lines-'));
  writeFileSync(join(dir, 'Dockerfile'), 'FROM nginx:1.27\nEXPOSE 8080\n');
  const out: { did: string; err: string }[] = [], left = lines.map((line, n) => ({ line, n }));
  const { NODE_ENV: _, PLATINUM_OUTPUT: __, ...env } = process.env;   // NODE_ENV=test silences the usage text
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let c; (c = left.shift());) {
      const url = `http://127.0.0.1:${server.port}/case${c.n}`;
      const p = Bun.spawn([process.execPath, MAIN, ...c.line.map((w) => w.replace('URL', url))], {
        cwd: dir, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: url, NO_COLOR: '1', HOME: dir },
      });
      const [text, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      const why = /✗ (.*)/.exec(err)?.[1];
      out[c.n] = { err, did: [code, ...(text.includes('USAGE') && code === 0 ? [`help ${/\(([a-z ]+?)( v[\d.]+)?\)/.exec(text)?.[1]}`] : seen[c.n]!), ...(why ? [why] : [])].join(' | ').replaceAll(url, 'URL') };
    }
  }));
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
  return out;
}
