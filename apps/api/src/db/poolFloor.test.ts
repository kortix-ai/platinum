// THE POOL FLOOR IS THE API SERVER'S, AND A SCRIPT'S POOLS STAY SMALL.
//
// db/client.ts used to start PT_DB_POOL_MIN's floor on import, so every script that imports it held the API's
// floor too: the script units load /etc/platinum/node.env, which sizes the API. Prod us-east 2026-12-29 22:02:19Z,
// alert-cron and vol-sweep started in the same second, each opened the floor (16 on the NYC control plane), and
// the regional database (max_connections 100) refused a status sample: "remaining connection slots are reserved
// for roles ...". The floor now starts from server.ts (startPoolFloor), and PT_DB_SCRIPT_POOL_MAX, which only the
// script units set, caps a script's request and control pools.
//
// Every check runs a real process against a database that refuses connections (127.0.0.1:1): the floor's line
// is printed when it starts, before any statement, so no database is needed to see whether it did.
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API = join(import.meta.dir, '../..');
const REPO = join(API, '../..');
const FLOOR_LINE = '[db] pool floor';
/** What db/client.ts prints on import, before any statement: proof the script reached it. */
const CLIENT_LINE = '[db] prepared statements';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/**
 * The API's node.env as the us-east control plane carries it, on a database nobody answers. systemctl is a stub
 * that does nothing: cas-sweep-tick starts the cas-gc unit inside its hour, and a test must never start a sweep.
 */
function scriptEnv(extra: Record<string, string> = {}): Record<string, string> {
  const work = mkdtempSync(join(tmpdir(), 'pool-floor-'));
  dirs.push(work);
  const bin = join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'systemctl'), 0o755);
  return {
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: work, TMPDIR: work,
    DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    PT_DB_POOL_MIN: '16', PT_DB_POOL_MAX: '16', PT_DB_POOL_MONITOR: '0',
    // Where the sweeps keep state: a scratch directory, never the box's /var/lib.
    STATE_DIRECTORY: work, PT_CAS_GC_STATE_FILE: join(work, 'cas-gc-state.json'), PT_CAS_GC_ENABLED: '0',
    ...extra,
  };
}

/** Run `bun <args>` from apps/api with only `env` (no .env file), at most `ms`; its output, both streams. */
async function run(args: string[], env: Record<string, string>, ms = 45_000): Promise<string> {
  const p = Bun.spawn([process.execPath, '--no-env-file', ...args], { cwd: API, env, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => p.kill('SIGKILL'), ms);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  clearTimeout(timer);
  return out + err;
}

const importClient = (after = '') => ['-e', `
  const c = await import('./src/db/client.ts');
  ${after}
  const p = await import('./src/db/poolSize.ts');
  console.log('IMPORTED request_max=' + p.requestPoolMax() + ' budget=' + p.controlPlaneDbConnections(process.env));
  process.exit(0);`];

describe('db/client', () => {
  test('importing it starts no pool floor, whatever PT_DB_POOL_MIN says', async () => {
    const out = await run(importClient(), scriptEnv());
    expect(out).toContain('IMPORTED');
    expect(out).not.toContain(FLOOR_LINE);
  }, 60_000);

  test('the server starts it: startPoolFloor() warms PT_DB_POOL_MIN connections', async () => {
    const out = await run(importClient('c.startPoolFloor(); c.startPoolFloor();'), scriptEnv());
    expect(out).toContain('IMPORTED');
    expect(out).toContain(`${FLOOR_LINE} 16 (PT_DB_POOL_MIN)`);
    // Once, however often it is called.
    expect(out.split(FLOOR_LINE).length - 1).toBe(1);
  }, 60_000);

  test("PT_DB_SCRIPT_POOL_MAX caps the process's request pool, and leaves the API's PT_DB_POOL_MAX for alert-cron's budget", async () => {
    const capped = await run(importClient(), scriptEnv({ PT_DB_SCRIPT_POOL_MAX: '4' }));
    const uncapped = await run(importClient(), scriptEnv());
    expect(capped).toContain('IMPORTED request_max=4 ');
    expect(uncapped).toContain('IMPORTED request_max=16 ');
    // db_conn_leak's threshold counts the API's pools from the env: the cap must not shrink it.
    const budget = (s: string) => s.match(/budget=(\d+)/)?.[1];
    expect(budget(capped)).toBeDefined();
    expect(budget(capped)).toBe(budget(uncapped));
  }, 60_000);

  test('the API server ignores PT_DB_SCRIPT_POOL_MAX, so a copy in node.env cannot shrink its pools', async () => {
    // An entrypoint at <dir>/src/server.ts is what Bun.main reads for the server unit (bun run src/server.ts).
    const env = scriptEnv({ PT_DB_SCRIPT_POOL_MAX: '4' });
    mkdirSync(join(env.TMPDIR!, 'src'));
    const main = join(env.TMPDIR!, 'src', 'server.ts');
    writeFileSync(main, `await import(${JSON.stringify(join(API, 'src/db/client.ts'))});
      const p = await import(${JSON.stringify(join(API, 'src/db/poolSize.ts'))});
      console.log('IMPORTED request_max=' + p.requestPoolMax() + ' ');
      process.exit(0);`);
    const out = await run([main], env);
    expect(out).toContain('IMPORTED request_max=16 ');
    expect(out).toContain('PT_DB_SCRIPT_POOL_MAX=4 is in the API server\'s environment: ignored');
  }, 60_000);
});

// Every bun script a unit on the control plane runs with node.env: the systemd units, and deploy-bundle.sh's
// transient systemd-run steps.
function scriptUnits(): Array<{ unit: string; script: string; text: string }> {
  const out: Array<{ unit: string; script: string; text: string }> = [];
  const dir = join(REPO, 'infra/systemd');
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.service'))) {
    const text = readFileSync(join(dir, f), 'utf8');
    if (!/^EnvironmentFile=-?\/etc\/platinum\/node\.env$/m.test(text)) continue;
    // Bun accepts runtime flags before `run` too (the CP header parser limit).
    const m = text.match(/^ExecStart=.*\bbun (?:--?\S+ )*(?:run )?(?:--?\S+ )*(\S+\.ts)\s*$/m);
    if (m) out.push({ unit: f, script: m[1]!, text });
  }
  const bundle = readFileSync(join(REPO, 'infra/deploy-bundle.sh'), 'utf8');
  for (const m of bundle.matchAll(/systemd-run [^\n]*\\\n(?:[^\n]*\\\n)*?\s*\/root\/\.bun\/bin\/bun (scripts\/\S+\.ts)/g)) {
    if (m[0].includes('/etc/platinum/node.env')) out.push({ unit: `deploy-bundle.sh systemd-run`, script: m[1]!, text: m[0] });
  }
  return out;
}

describe('the control plane\'s script units', () => {
  const units = scriptUnits();
  const scripts = units.filter((u) => u.script !== 'src/server.ts');

  test('are found: the server, alert-cron, vol-sweep, cas-gc and its tick, and the deploy\'s template prebuild', () => {
    expect(units.map((u) => u.script)).toContain('src/server.ts');
    for (const s of ['scripts/alert-cron.ts', 'scripts/vol-sweep.ts', 'scripts/cas-sweep.ts', 'scripts/cas-sweep-tick.ts', 'scripts/prebuild-browser-templates.ts']) {
      expect(scripts.map((u) => u.script)).toContain(s);
    }
  });

  test('each caps its pools with PT_DB_SCRIPT_POOL_MAX of at most 4', () => {
    for (const u of scripts) {
      const n = Number(u.text.match(/(?:^Environment=|-E )PT_DB_SCRIPT_POOL_MAX=(\d+)/m)?.[1]);
      expect({ unit: u.unit, capped: n >= 1 && n <= 4 }).toEqual({ unit: u.unit, capped: true });
    }
  });

  test('none of them starts a pool floor, run as the unit runs it with the API\'s node.env', async () => {
    const outs = await Promise.all(scripts.map(async (u) => ({ script: u.script, out: await run([u.script], scriptEnv()) })));
    for (const { script, out } of outs) expect({ script, floor: out.includes(FLOOR_LINE) }).toEqual({ script, floor: false });
    // Not vacuous: these load db/client before they meet the dead database, so a floor started on import would show.
    const loadsClient = ['scripts/alert-cron.ts', 'scripts/vol-sweep.ts', 'scripts/cas-sweep.ts', 'scripts/prebuild-browser-templates.ts'];
    for (const { script, out } of outs.filter((o) => loadsClient.includes(o.script))) {
      expect({ script, loaded: out.includes(CLIENT_LINE) }).toEqual({ script, loaded: true });
    }
  }, 120_000);

  test('only the server, and the harnesses that stand in for it, call startPoolFloor', () => {
    const callers: string[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(join(API, rel), { withFileTypes: true })) {
        const p = `${rel}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
        if (!e.name.endsWith('.ts') || e.name.endsWith('.test.ts')) continue;
        if (/startPoolFloor\(\);/.test(readFileSync(join(API, p), 'utf8'))) callers.push(p);
      }
    };
    walk('src');
    walk('scripts');
    expect(callers.sort()).toEqual(['scripts/cp-admit-burst.ts', 'scripts/cp-burst.ts', 'src/server.ts']);
  });
});
