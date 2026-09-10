import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const files: string[] = [];
afterEach(async () => { await Promise.all(files.splice(0).map(file => rm(file, { force: true }))); });

async function waitFor(file: string, timeout = 2_000) {
  const until = Date.now() + timeout;
  while (!existsSync(file) && Date.now() < until) await Bun.sleep(10);
  if (!existsSync(file)) throw new Error('meter child did not capture its in-memory count');
}

test('SIGKILL loses captured, unflushed memory: crash durability is explicitly not claimed', async () => {
  const marker = join(tmpdir(), `platinum-request-meter-crash-${process.pid}-${Date.now()}.json`);
  files.push(marker);
  const moduleUrl = new URL('./requestBuffer.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    import { RequestBuffer } from ${JSON.stringify(moduleUrl)};
    const b = new RequestBuffer(async () => 0);
    const p = { sandbox_id: 'sbx_crash', org_id: 'org_crash', user_id: null,
      ts: '2026-09-08T12:00:00.000Z', unit: 7, rows_enabled: true, accumulators: true, enforced: true };
    b.reserve(p).served(); b.reserve(p).served(); b.reserve(p).served();
    await Bun.write(process.env.METER_MARKER, JSON.stringify([...b.counts()]));
    setInterval(() => {}, 1_000);
  `], { env: { ...process.env, METER_MARKER: marker }, stdout: 'ignore', stderr: 'pipe' });
  await waitFor(marker);
  expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual([['sbx_crash', 3]]);
  child.kill('SIGKILL');
  expect(await child.exited).not.toBe(0);

  const fresh = Bun.spawn([process.execPath, '--eval', `
    import { RequestBuffer } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify([...new RequestBuffer(async () => 0).counts()]));
  `], { stdout: 'pipe', stderr: 'pipe' });
  expect(JSON.parse(await new Response(fresh.stdout).text())).toEqual([]);
  expect(await fresh.exited).toBe(0);
});
