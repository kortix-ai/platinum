// Offline tests for `-q` on snapshot/fork/clone/egress (it printed full tables, so a script could not capture
// the new id the way it does from `create -q`), and for the egress --mode help, which had the two modes swapped:
// the API reads `mode` as the default for unlisted destinations (apps/api/src/api/network.ts).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { sandboxCommand } from '../src/commands/sandbox';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';
const NEW = 'sbx_01JQXY7Z8Q0000000000000002';

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === 'POST' && path === `/v1/sandboxes/${SBX}/snapshot`) return Response.json({ snapshot_id: 'snap_1', state: 'ready' });
      if (req.method === 'POST' && path === `/v1/sandboxes/${SBX}/fork`) return Response.json({ id: NEW, state: 'running' }, { status: 201 });
      if (req.method === 'POST' && path === `/v1/sandboxes/${SBX}/clone`) return Response.json({ id: NEW, state: 'running' }, { status: 201 });
      if (req.method === 'POST' && path === `/v1/sandboxes/${SBX}/egress-policy`) return Response.json({ mode: 'deny', cidrs: ['10.0.0.0/8'] });
      return Response.json({ error: 'no route', path }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const env: Record<string, string | undefined> = { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' };
  delete env.PLATINUM_OUTPUT;   // table mode, where -q applies
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe', env,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}\n--- stderr ---\n${err}\n--- stdout ---\n${out}`);
  return { code, out, err };
}

describe('-q prints only the new id', () => {
  test('snapshot -q prints the snapshot id', async () => {
    expect((await pt(['sandbox', 'snapshot', SBX, '-q'])).out).toBe('snap_1\n');
  });
  test('fork -q prints the fork id', async () => {
    expect((await pt(['sandbox', 'fork', SBX, '-q'])).out).toBe(`${NEW}\n`);
  });
  test('clone -q prints the clone id', async () => {
    expect((await pt(['sandbox', 'clone', SBX, '-q'])).out).toBe(`${NEW}\n`);
  });
  test('egress -q prints nothing', async () => {
    expect((await pt(['sandbox', 'egress', SBX, '--mode', 'deny', '--cidrs', '10.0.0.0/8', '-q'])).out).toBe('');
  });
  test('without -q the table still prints', async () => {
    expect((await pt(['sandbox', 'clone', SBX])).out).toContain(NEW);
  });
});

describe('egress --mode help matches the API', () => {
  test("'allow' blocks the listed CIDRs, 'deny' allows only them", () => {
    const desc = String((sandboxCommand as any).subCommands.egress.args.mode.description);
    expect(desc).toContain("'allow': reach everything except --cidrs");
    expect(desc).toContain("'deny': reach only --cidrs");
    expect(desc).not.toContain('allowlist');
  });
});
