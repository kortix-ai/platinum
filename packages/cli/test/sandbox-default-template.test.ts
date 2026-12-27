// `pt sandbox create` with no -t on an org that has no ready template yet (a
// new install) names no template, so the API builds its default image on that
// create, instead of refusing before it asks.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { GPU_TEMPLATE_NAME as API_GPU_TEMPLATE_NAME } from '../../../apps/api/src/gpuTemplate';
import { GPU_TEMPLATE_NAME } from '../src/commands/sandbox';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let templates: any[] = [];
let creates: any[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === '/v1/sandboxes' && req.method === 'POST') {
        creates.push(await req.json());
        return Response.json({ id: SBX, name: null, state: 'running', host_id: 'host_1' }, { status: 201 });
      }
      if (p === '/v1/templates') return Response.json(templates);
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  if (code !== 0) throw new Error(`pt exited ${code}\n--- stderr ---\n${err}\n--- stdout ---\n${out}`);
  return { code, out, err };
}

describe('pt sandbox create, no -t', () => {
  test('with no ready template it names none, and says the first create builds the default', async () => {
    templates = [{ id: 'tpl_b', name: 'building-one', state: 'building' }];
    creates = [];
    const r = await pt(['sandbox', 'create', '--no-wait']);
    expect(creates).toHaveLength(1);
    expect('template' in creates[0]).toBe(false);
    expect(r.err + r.out).toContain('builds the default one');
  });

  test('the browser service\'s own images are never the default', async () => {
    templates = [{ id: 'tpl_1', name: 'browser-3d8e0ae1-3ec84618', state: 'ready' }, { id: 'tpl_2', name: 'headful-browser-de0a4992-042249ce', state: 'ready' }];
    creates = [];
    await pt(['sandbox', 'create', '--no-wait']);
    expect('template' in creates[0]).toBe(false);
    templates.push({ id: 'tpl_3', name: 'browser-tools', state: 'ready' });
    await pt(['sandbox', 'create', '--no-wait']);
    expect(creates[1].template).toBe('browser-tools');
  });

  test('a ready pt-base is still picked by name', async () => {
    templates = [{ id: 'tpl_1', name: 'other', state: 'ready' }, { id: 'tpl_2', name: 'pt-base', state: 'ready' }];
    creates = [];
    await pt(['sandbox', 'create', '--no-wait']);
    expect(creates[0].template).toBe('pt-base');
  });

  test('without GPUs a GPU template is never the default', async () => {
    templates = [{ id: 'tpl_1', name: 'cuda-pytorch-2.16.0-9d7b363f', state: 'ready' }, { id: 'tpl_2', name: 'CUDA', state: 'ready' },
      { id: 'tpl_4', name: 'own-cuda-pytorch-2.16.0-9d7b363f', state: 'ready' }];
    for (const args of [[], ['--gpus', '0']]) {
      creates = [];
      await pt(['sandbox', 'create', '--no-wait', ...args]);
      expect('template' in creates[0]).toBe(false);
    }
    templates.push({ id: 'tpl_3', name: 'barracuda', state: 'ready' });
    creates = [];
    await pt(['sandbox', 'create', '--no-wait']);
    expect(creates[0].template).toBe('barracuda');
  });

  test('the CLI knows the GPU templates the API knows', () => {
    expect(String(GPU_TEMPLATE_NAME)).toBe(String(API_GPU_TEMPLATE_NAME));
  });

  test('with GPUs it names none, so the API boots its GPU template; -t still wins', async () => {
    templates = [{ id: 'tpl_1', name: 'pt-base', state: 'ready' }];
    creates = [];
    await pt(['sandbox', 'create', '--no-wait', '--gpus', '1']);
    await pt(['sandbox', 'create', '--no-wait', '--gpus', '1', '-t', 'pt-base']);
    expect(creates.map((c) => [c.gpus, c.template])).toEqual([[1, undefined], [1, 'pt-base']]);
  });
});
