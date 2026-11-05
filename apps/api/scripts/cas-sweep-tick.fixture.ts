// Drives the real scripts/cas-sweep-tick.ts (and cas-sweep.ts) in a child process.
// Three things are stubbed, none of them in the script: the wall clock by a
// --preload, systemctl by a shell script earlier on PATH, and the state file by
// the env var it already reads.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API_DIR = new URL('..', import.meta.url).pathname;
const SYSTEMCTL = `#!/bin/sh
echo "$*" >> "$FAKE_SYSTEMCTL_LOG"
case "$1" in
  is-active) echo "\${FAKE_UNIT_STATE:-inactive}"; exit 3 ;;
  start) echo "unit refused" >&2; exit "\${FAKE_START_EXIT:-0}" ;;
esac
`;

export type Fired = { exitCode: number; out: string; systemctl: string[]; ms: number };
type Firing = { at: string; script?: string; unitState?: string; startExit?: number; env?: Record<string, string> };

export function tickBox() {
  const dir = mkdtempSync(join(tmpdir(), 'cas-sweep-tick-'));
  const log = join(dir, 'systemctl.log');
  const state = join(dir, 'state.json');
  const clock = join(dir, 'clock.ts');
  writeFileSync(join(dir, 'systemctl'), SYSTEMCTL);
  chmodSync(join(dir, 'systemctl'), 0o755);
  writeFileSync(clock, 'const t = Date.parse(process.env.FAKE_NOW!); Date.now = () => t;\n');
  const spawn = (o: Firing) => Bun.spawn([process.execPath, '--preload', clock, o.script ?? 'scripts/cas-sweep-tick.ts'], {
    cwd: API_DIR, stdout: 'pipe', stderr: 'pipe',
    env: {
      PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME ?? '/tmp', FAKE_NOW: o.at, FAKE_SYSTEMCTL_LOG: log,
      FAKE_UNIT_STATE: o.unitState ?? 'inactive', FAKE_START_EXIT: String(o.startExit ?? 0), PT_CAS_GC_STATE_FILE: state,
      ...o.env,
    },
  });
  return {
    state,
    writeState: (o: unknown) => writeFileSync(state, JSON.stringify(o)),
    stateExists: () => existsSync(state),
    removeState: () => rmSync(state, { force: true }),
    readState: () => JSON.parse(readFileSync(state, 'utf8')),
    remove: () => rmSync(dir, { recursive: true, force: true }),
    /** Started and left running, for a test that kills it. */
    spawn: (o: Firing) => spawn(o),
    fire: async (o: Firing): Promise<Fired> => {
      rmSync(log, { force: true });
      const t0 = performance.now();
      const p = spawn(o);
      const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      const ms = performance.now() - t0;
      return { exitCode, out: stdout + stderr, ms, systemctl: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
    },
  };
}

export const START_SWEEP = 'start --no-block platinum-cas-gc.service';
export const IS_ACTIVE = 'is-active platinum-cas-gc.service';
