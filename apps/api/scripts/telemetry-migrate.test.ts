// The schema step as a deploy runs it. What it does to a store: src/telemetry/migrate.int.test.ts.
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { migrateStore } from '../src/telemetry/migrate';

const run = async (env: Record<string, string>) => {
  const p = Bun.spawn([process.execPath, 'scripts/telemetry-migrate.ts'], { cwd: join(import.meta.dir, '..'), env: { PATH: process.env.PATH!, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, text: out + err };
};

test('no store: exits 0 without a word', async () => {
  expect(await run({})).toEqual({ code: 0, text: '' });
  expect(await run({ PT_TELEMETRY_READ_URL: 'http://r:p@127.0.0.1:1/t', PT_TELEMETRY_OWNER_URL: '' })).toEqual({ code: 0, text: '' });
});

test('a store that cannot be reached fails the step, names no password, and says what follows', async () => {
  const at = (u: string) => `http://${u}:topsecret@127.0.0.1:1/t`;
  const { code, text } = await run({ PT_TELEMETRY_OWNER_URL: at('o'), PT_TELEMETRY_READ_URL: at('r'), PT_TELEMETRY_WRITE_URL: at('w') });
  expect(code).toBe(1);
  expect(text).toContain('[capability-lost] telemetry.schema');
  expect(text).not.toContain('topsecret');
  expect((await run({ PT_TELEMETRY_OWNER_URL: at('o') })).text).toContain('must be set too');
});

test('a store that never answers is given up on when the time is over', async () => {
  const silent = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
  const at = (u: string) => `http://${u}:p@127.0.0.1:${silent.port}/t`;
  const t0 = Date.now();
  await expect(migrateStore({ ownerUrl: at('o'), readUrl: at('r'), writeUrl: at('w'), region: '', signal: AbortSignal.timeout(300) })).rejects.toThrow();
  expect(Date.now() - t0).toBeLessThan(5_000);
  await silent.stop(true);
});
