// A temporary volume's heartbeat across close() and scope exit.
import { test, expect } from 'bun:test';
import { Platinum, VolumeBusyError } from '../src/index.js';

const VOL = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('closing a mounted temporary volume is refused and keeps it heartbeating', async () => {
  let mounted = true;
  const calls: string[] = [];
  const fetch = (async (url: any, init?: any) => {
    const p = new URL(String(url)).pathname;
    calls.push(`${init?.method ?? 'GET'} ${p}`);
    if (init?.method === 'POST' && p === '/v1/volumes') return json(201, { ...VOL, temporary: true });
    if (init?.method === 'DELETE') return mounted ? json(409, { code: 'volume_busy', error: 'mounted', mounts: [] }) : new Response(null, { status: 204 });
    return json(200, {});
  }) as typeof globalThis.fetch;
  const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch });
  const vol = await pt.volumes.temp();
  await expect(vol.close()).rejects.toBeInstanceOf(VolumeBusyError);
  // Still beating: stopped here, the server would reap it 10 minutes after the detach.
  expect((vol as any)._heartbeat).toBeDefined();
  mounted = false;
  await vol.close();
  expect((vol as any)._heartbeat).toBeUndefined();
  expect(calls.filter((c) => c.startsWith('DELETE')).length).toBe(2);
});

test('leaving an `await using` scope stops the heartbeat even when the close is refused', async () => {
  const fetch = (async (url: any, init?: any) => {
    const p = new URL(String(url)).pathname;
    if (init?.method === 'POST' && p === '/v1/volumes') return json(201, { ...VOL, temporary: true });
    if (init?.method === 'DELETE') return json(409, { code: 'volume_busy', error: 'mounted', mounts: [] });
    return json(200, {});
  }) as typeof globalThis.fetch;
  const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch });
  const vol = await pt.volumes.temp();
  // The handle is out of scope: nobody can close it again, so a heartbeat
  // left running would keep the volume for the life of the process.
  await expect((vol as any)[(Symbol as any).asyncDispose ?? Symbol.for('Symbol.asyncDispose')]()).rejects.toBeInstanceOf(VolumeBusyError);
  expect((vol as any)._heartbeat).toBeUndefined();
});
