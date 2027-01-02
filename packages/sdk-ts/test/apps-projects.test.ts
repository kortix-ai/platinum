// Apps: projects, and the project of an app.
import { describe, test, expect } from 'bun:test';
import { Platinum, PlatinumError, ValidationError } from '../src/index.js';

type Call = { method: string; path: string; body?: any };
const P = '/v1/apps/projects';

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: String(url).slice('http://t'.length), body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

describe('apps: projects', () => {
  test('each call hits its route, and an edit sends variables as those of an app', async () => {
    const { pt, calls } = client();
    await pt.apps.projects.list();
    await pt.apps.projects.create({ name: 'Shop', runtime_env: { A: '1' } });
    await pt.apps.projects.get('prj_1');
    await pt.apps.projects.update('prj_1', { env_mode: 'merge', runtime_env: { A: '1', T: { value: 's', secret: true }, OLD: null }, build_env: { B: '2' } });
    await pt.apps.projects.delete('prj_1');
    await pt.apps.projects.deploy('prj_1');
    expect(calls).toEqual([
      { method: 'GET', path: P, body: undefined },
      { method: 'POST', path: P, body: { name: 'Shop', runtime_env: { A: { value: '1' } } } },
      { method: 'GET', path: `${P}/prj_1`, body: undefined },
      { method: 'PATCH', path: `${P}/prj_1`, body: { env_mode: 'merge', runtime_env: { A: { value: '1' }, T: { value: 's', secret: true }, OLD: null }, build_env: { B: { value: '2' } } } },
      { method: 'DELETE', path: `${P}/prj_1`, body: undefined },
      { method: 'POST', path: `${P}/prj_1/deploy`, body: {} },
    ]);
  });

  test('an app is made in a project, and put in one or taken out by that alone', async () => {
    const { pt, calls } = client();
    await pt.apps.create({ slug: 'a', port: 1, project_id: 'prj_1' });
    await pt.apps.update('app_1', { project_id: 'prj_1' });
    await pt.apps.update('app_1', { project_id: null });
    expect(calls.map((c) => c.body)).toEqual([{ slug: 'a', port: 1, project_id: 'prj_1' }, { project_id: 'prj_1' }, { project_id: null }]);
  });

  test('a deploy that every app was refused answers why; one refused as a whole throws, and neither is sent again', async () => {
    const said = { deployments: [], refused: [{ app_id: 'app_1', slug: 'a', error: 'no such volume', code: 'volume_not_found' }] };
    const all = client(said, 409);
    expect([await all.pt.apps.projects.deploy('prj_1'), all.calls.length]).toEqual([said, 1]);
    for (const [status, code] of [[402, 'insufficient_credits'], [409, 'conflict'], [503, 'unavailable']] as const) {
      const { pt, calls } = client({ error: 'no', code }, status);
      const e = await pt.apps.projects.deploy('prj_1').catch((x) => x);
      expect([e instanceof PlatinumError, e.status, e.code, calls.length]).toEqual([true, status, code, 1]);
    }
  });

  test('a deploy goes on after the app that the answer before named', async () => {
    const { pt, calls } = client({ deployments: [], refused: [], not_asked: 1, next: 'web' });
    const { next } = await pt.apps.projects.deploy('prj_1');
    await pt.apps.projects.deploy('prj_1', { after: next });
    expect(calls.map((c) => c.path)).toEqual([`${P}/prj_1/deploy`, `${P}/prj_1/deploy?after=web`]);
  });

  test('an edit that names nothing, a map that would arrive empty and a bad id are refused before any request', async () => {
    const { pt, calls } = client();
    const p = pt.apps.projects;
    for (const send of [() => p.update('prj_1', {}), () => p.update('prj_1', { env_mode: 'merge' }), () => p.update('prj_1', { runtime_env: new Map([['A', '1']]) as any }),
      () => p.update('prj_1', { name: 'x', env_mode: 'other' as any }), () => p.create({ name: ' ' }), () => p.get('../x'), () => p.delete('a/b')]) {
      expect(await send().catch((e) => e)).toBeInstanceOf(ValidationError);
    }
    expect(calls).toEqual([]);
  });
});
