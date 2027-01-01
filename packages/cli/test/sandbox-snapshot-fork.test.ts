// Offline tests for `pt sandbox snapshot`, `pt sandbox fork --name` and the
// help text of `pt sandbox fs mkdir`. Requests go to a local stub of the API.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { sandboxCommand } from '../src/commands/sandbox';

const sub = (cmd: any, name: string): any => cmd.subCommands[name];

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';
const FORK = 'sbx_01JQXY7Z8Q0000000000000001';

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let calls: Array<{ method: string; path: string; body: any }> = [];
let renameStatus = 200;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === 'GET' ? undefined : await req.json().catch(() => undefined);
      calls.push({ method: req.method, path, body });
      if (req.method === 'POST' && path === `/v1/sandboxes/${SBX}/snapshot`) {
        return Response.json({ snapshot_id: 'snap_1', state: 'ready' });
      }
      if (req.method === 'POST' && path === `/v1/sandboxes/${SBX}/fork`) {
        return Response.json({ id: FORK, name: null, state: 'running' }, { status: 201 });
      }
      if (req.method === 'PATCH' && path === `/v1/sandboxes/${FORK}`) {
        if (renameStatus !== 200) return Response.json({ error: 'name already in use', code: 'name_taken' }, { status: renameStatus });
        return Response.json({ id: FORK, name: body?.name ?? null, state: 'running' });
      }
      return Response.json({ error: 'no route', path }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, out, err };
}

function expectOk(r: { code: number; out: string; err: string }): void {
  if (r.code !== 0) throw new Error(`pt exited ${r.code}\n--- stderr ---\n${r.err}\n--- stdout ---\n${r.out}`);
}

describe('pt sandbox snapshot', () => {
  test('sends an empty body and describes a disk-only snapshot', async () => {
    calls = [];
    expectOk(await pt(['sandbox', 'snapshot', SBX]));
    const post = calls.find((c) => c.path.endsWith('/snapshot'))!;
    expect(post.body).toEqual({});
    const snapshot = sub(sandboxCommand, 'snapshot');
    expect(snapshot.meta.description).toContain('memory and processes are not captured');
    expect(Object.keys(snapshot.args)).not.toContain('name');
  });
});

describe('pt sandbox fork --name', () => {
  test('names the new sandbox after the fork', async () => {
    calls = []; renameStatus = 200;
    const r = await pt(['sandbox', 'fork', SBX, '--name', 'branch-a']);
    expectOk(r);
    expect(calls.find((c) => c.path.endsWith('/fork'))!.body).toEqual({});
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.path).toBe(`/v1/sandboxes/${FORK}`);
    expect(patch.body).toEqual({ name: 'branch-a' });
    expect(JSON.parse(r.out).name).toBe('branch-a');
  });

  test('without --name sends no rename', async () => {
    calls = []; renameStatus = 200;
    expectOk(await pt(['sandbox', 'fork', SBX]));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  test('a failed rename reports the fork that was created', async () => {
    calls = []; renameStatus = 409;
    const r = await pt(['sandbox', 'fork', SBX, '--name', 'taken']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(FORK);
  });
});

describe('pt sandbox fs mkdir', () => {
  test('help does not advertise a -p flag', async () => {
    const mkdir = sub(sub(sandboxCommand, 'fs'), 'mkdir');
    expect(mkdir.meta.description).toContain('missing parents');
    expect(mkdir.meta.description).not.toContain('-p');
  });
});
