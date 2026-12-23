// Two boxes can have names that look the same, so the question before a delete also gives the id.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

const LIKE = 'wo\u200drk';   // shows as "work"
const boxes = [['sbx_real', 'work'], ['sbx_like', LIKE]].map(([id, name]) => ({ id, name: `box-${name}`, state: 'running', metadata: { 'pt.experience': 'box', 'pt.box': name } }));
let server: ReturnType<typeof Bun.serve>, writes: string[] = [];
beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (req.method !== 'GET') { writes.push(`${req.method} ${p}`); return new Response(null, { status: 204 }); }
    return Response.json(p === '/v1/auth/me' ? { orgId: 'org_1', features: { ptxpEnabled: true } } : p === '/v1/sandboxes' ? boxes : boxes.find((b) => p.endsWith(b.id)));
  } });
});
afterAll(() => server?.stop(true));

test('pt box rm asks with the id of the box it deletes', async () => {
  for (const [name, id, answer] of [['work', 'sbx_real', 'n'], [LIKE, 'sbx_like', 'n'], [LIKE, 'sbx_like', 'y']] as const) {
    writes = [];
    const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), 'box', 'rm', name], { stdin: new TextEncoder().encode(`${answer}\n`), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, NO_COLOR: '1', PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` } });
    const said = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join('');
    expect([await p.exited, said.includes(`(${id}) and everything under /work on it?`), writes]).toEqual([0, true, answer === 'y' ? [`DELETE /v1/sandboxes/${id}`] : []]);
  }
}, 30_000);
