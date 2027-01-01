// Apps: the deploy hook.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index.js';

test('deployHook.create answers where to POST on this API and the key apart, and remove ends it', async () => {
  const sent: string[] = [];
  const pt = new Platinum({ token: 'tok', apiUrl: 'http://t/', fetch: (async (url: any, init?: any) => {
    sent.push(`${init.method} ${new URL(url).pathname}`);
    return Response.json(init.method === 'DELETE' ? { deploy_hook: null } : { path: '/v1/apps/app_1/deploy-hook/run?key=a-b_c', created_at: '2026-12-28T10:00:00Z' });
  }) as typeof fetch });
  expect(await pt.apps.deployHook.create('app_1')).toEqual({ url: 'http://t/v1/apps/app_1/deploy-hook/run', key: 'a-b_c', created_at: '2026-12-28T10:00:00Z' });
  expect(await pt.apps.deployHook.remove('app_1')).toEqual({ deploy_hook: null });
  expect(sent).toEqual(['POST /v1/apps/app_1/deploy-hook', 'DELETE /v1/apps/app_1/deploy-hook']);
});
