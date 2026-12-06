// claimPorts (test/ports.ts): the ports the browser e2e files hand to Chromium and the CDP proxy.
// api-unit runs those files in parallel processes; each used to count up from its own random base
// with no claim, so two of them could pick one port (EADDRINUSE on the second proxy, whose client
// then talked to the other file's guest).
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pt-ports-test-'));
process.env.PT_TEST_PORT_DIR = join(dir, 'locks');
const { bindable, claimPorts, freePorts } = await import('./ports');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PORTS = join(import.meta.dir, 'ports.ts');
const child = join(dir, 'child.ts');
// One parallel test file: claims `count` pairs from `start` and holds them while it runs.
writeFileSync(child, `import { claimPorts } from ${JSON.stringify(PORTS)};
const [start, count, hold] = process.argv.slice(2).map(Number);
const got: number[] = [];
for (let i = 0; i < count; i++) got.push(await claimPorts(2, start));
console.log(JSON.stringify(got));
await Bun.sleep(hold);
`);

async function freeBase(n: number): Promise<number> {
  for (let b = 23000 + Math.floor(Math.random() * 6000); ; b += n) {
    let ok = true;
    for (let p = b; p < b + n && ok; p++) ok = await bindable(p);
    if (ok) return b;
  }
}

test('a port another program listens on is never handed out', async () => {
  const p = await freeBase(4);
  const squat: Server = createServer();
  await new Promise<void>((r) => squat.listen({ port: p + 1, host: '127.0.0.1' }, () => r()));
  try {
    const base = await claimPorts(2, p);
    expect([base, base + 1]).not.toContain(p + 1);
    expect(await bindable(base)).toBe(true);
    expect(await bindable(base + 1)).toBe(true);
    freePorts(base, 2);
  } finally {
    await new Promise<void>((r) => squat.close(() => r()));
  }
});

test('parallel test files starting from one port never get the same one', async () => {
  const start = await freeBase(200);
  const procs = [0, 1, 2, 3].map(() => Bun.spawn(['bun', child, String(start), '20', '1500'], {
    env: { ...process.env }, stdout: 'pipe', stderr: 'inherit',
  }));
  const outs = await Promise.all(procs.map(async (p) => JSON.parse((await new Response(p.stdout).text()).trim()) as number[]));
  await Promise.all(procs.map((p) => p.exited));
  const all = outs.flat().flatMap((b) => [b, b + 1]);
  expect(all.length).toBe(4 * 20 * 2);
  expect(new Set(all).size).toBe(all.length);
}, 30000);

test('a lock left by a process that is gone is taken over, and a live one is not', async () => {
  const p = await freeBase(4);
  const locks = process.env.PT_TEST_PORT_DIR!;
  mkdirSync(locks, { recursive: true });
  const dead = Bun.spawn(['true']);
  await dead.exited;
  writeFileSync(join(locks, String(p)), String(dead.pid));
  writeFileSync(join(locks, String(p + 2)), String(process.ppid));
  expect(await claimPorts(1, p)).toBe(p);
  expect(await claimPorts(1, p + 2)).not.toBe(p + 2);
});

test('a process that exits leaves no lock behind', async () => {
  const p = await freeBase(4);
  const c = Bun.spawn(['bun', child, String(p), '1', '0'], { env: { ...process.env }, stdout: 'pipe' });
  const [base] = JSON.parse((await new Response(c.stdout).text()).trim()) as number[];
  await c.exited;
  expect(existsSync(join(process.env.PT_TEST_PORT_DIR!, String(base)))).toBe(false);
  expect(existsSync(join(process.env.PT_TEST_PORT_DIR!, String(base + 1)))).toBe(false);
});
