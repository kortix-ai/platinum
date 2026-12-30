// Apps: projects, and the project of an app.
import { describe, test, expect } from 'bun:test';
import { Platinum, ValidationError } from '../src/index.js';

type Call = { method: string; path: string; body?: any };
const P = '/v1/apps/projects';

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

describe('apps: projects', () => {
  test('each call hits its route', async () => {
    const { pt, calls } = client();
    await pt.apps.projects.list();
    await pt.apps.projects.create({ name: 'Shop' });
    await pt.apps.projects.get('prj_1');
    await pt.apps.projects.update('prj_1', { name: 'The shop' });
    await pt.apps.projects.delete('prj_1');
    expect(calls).toEqual([
      { method: 'GET', path: P, body: undefined },
      { method: 'POST', path: P, body: { name: 'Shop' } },
      { method: 'GET', path: `${P}/prj_1`, body: undefined },
      { method: 'PATCH', path: `${P}/prj_1`, body: { name: 'The shop' } },
      { method: 'DELETE', path: `${P}/prj_1`, body: undefined },
    ]);
  });

  test('an app is made in a project, and put in one or taken out by that alone', async () => {
    const { pt, calls } = client();
    await pt.apps.create({ slug: 'a', port: 1, project_id: 'prj_1' });
    await pt.apps.update('app_1', { project_id: 'prj_1' });
    await pt.apps.update('app_1', { project_id: null });
    expect(calls.map((c) => c.body)).toEqual([{ slug: 'a', port: 1, project_id: 'prj_1' }, { project_id: 'prj_1' }, { project_id: null }]);
  });

  test('a project without a name and a bad id are refused before any request', async () => {
    const { pt, calls } = client();
    const p = pt.apps.projects;
    for (const send of [() => p.update('prj_1', {} as any), () => p.update('prj_1', { name: ' ' }), () => p.create({ name: ' ' }), () => p.create(undefined as any), () => p.get('../x'), () => p.delete('a/b')]) {
      expect(await send().catch((e) => e)).toBeInstanceOf(ValidationError);
    }
    expect(calls).toEqual([]);
  });
});
