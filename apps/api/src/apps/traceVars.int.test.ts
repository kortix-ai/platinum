// What an app's VM is told of where its traces go, over the real routes and a real Postgres (apps/testRig.ts says what
// stands in for a host and a guest).
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';
import { traceTokenVm } from './traceToken';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), URL = 'https://api.example.test/v1/otlp/v1/traces';
let worker: typeof import('./worker');
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  worker = await import('./worker');
  Object.assign(worker.TUNING, { perProcess: 4, pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(async () => {
  if (!DB_READY) return;
  worker.__setAppsPlatformForTests({ runReleaseCmd: (id, cmd) => rig.runReleaseCmd(id, cmd) });
  (await import('../rateLimit')).__resetBucketsForTest();
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const envOf = async (sandboxId: string): Promise<Record<string, string>> => (await pg`SELECT env_vars FROM sandboxes WHERE id = ${sandboxId}`)[0]!.env_vars;
const ours = (env: Record<string, string>) => Object.keys(env).filter((k) => k.startsWith('OTEL_')).sort();
const VARS = ['OTEL_EXPORTER_OTLP_TRACES_COMPRESSION', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL'];

dbTest('each VM of a release that says so gets a key of its own, a second try the same; its command\'s VM gets none', async () => {
  const { platform } = await import('./platform');
  const twice: string[][] = [], cmd = ['sh', '-c', 'migrate'];
  worker.__setAppsPlatformForTests({
    runReleaseCmd: (id, c) => rig.runReleaseCmd(id, c),
    createVm: async (app, d, cfg, v) => {
      const told = { ...cfg, traces_to: URL }, first = await platform.createVm(app, d, told, v);
      // The one that made it died before it could say so: the next asks for the same VM, with the same body.
      await pg`UPDATE app_vms SET sandbox_id = NULL WHERE id = ${v.id}`;
      twice.push([first, await platform.createVm(app, d, told, v)]);
      await pg`UPDATE app_vms SET sandbox_id = ${first} WHERE id = ${v.id}`;
      return first;
    },
  });
  const a = await rig.createWithCmd('web:tv', 'tv', cmd);
  const d = await rig.ended(a.d);
  expect([d.status, d.error]).toEqual(['live', null]);
  expect(twice).toEqual([[d.sandbox_id, d.sandbox_id]]);
  const env = await envOf(d.sandbox_id);
  expect(ours(env)).toEqual(VARS);
  expect(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe(URL);
  const [name, key] = env.OTEL_EXPORTER_OTLP_TRACES_HEADERS!.split('=');
  const [row] = await pg`SELECT id FROM app_vms WHERE sandbox_id = ${d.sandbox_id}`;
  expect([name, traceTokenVm(key!)]).toEqual(['x-platinum-trace-token', row!.id]);
  expect(ours(await envOf(rig.ran.at(-1)!.sandboxId))).toEqual([]);
});

dbTest('a release that does not say so tells its VM nothing', async () => {
  const a = await rig.create('web:tv0', 'tv0');
  const d = await rig.ended(a.d);
  expect([d.status, d.config.traces_to]).toEqual(['live', undefined]);
  expect(ours(await envOf(d.sandbox_id))).toEqual([]);
});
