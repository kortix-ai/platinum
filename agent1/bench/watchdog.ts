// D2 — alive-but-unserving control-plane watchdog guard.
//
// SIGSTOP is the deterministic surrogate for the two observed CP wedges: the
// process remains alive and systemd still sees an active unit, but its Bun event
// loop and every HTTP route stop making progress. A separately scheduled rescue
// guarantees a failed challenger cannot leave agent1 unavailable.

import type { Provider } from './provider';
import { liveness } from './liveness';

const CP = 'agent1-cp';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function ssh(script: string, timeoutMs = 20_000): Promise<string> {
  const proc = Bun.spawn(['ssh', CP, script], { stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`agent1 CP command failed (${code}): ${stderr.trim().slice(0, 300)}`);
  return stdout.trim();
}

async function publicHealthy(api: string): Promise<boolean> {
  try {
    const response = await fetch(`${api}/health`, { signal: AbortSignal.timeout(3_000) });
    if (!response.ok) return false;
    return (await response.json() as { status?: string }).status === 'ok';
  } catch {
    return false;
  }
}

export interface WatchdogReport {
  benchVersion: 7;
  layer: 'L3-chaos';
  case: 'cp-watchdog';
  lane: 'agent1';
  startedAt: string;
  unit: string;
  watchdogConfiguredSec: number;
  oldPid: number;
  newPid: number | null;
  processReplaced: boolean;
  rescueFired: boolean;
  selfHealed: boolean;
  publicHealthRtoSec: number | null;
  rtoSec: number | null;
  publicHealthRestored: boolean;
  livenessHeld: boolean;
  livenessDetail: string;
  invariantHeld: boolean;
  notes: string[];
}

export async function runWatchdog(p: Provider, lane: string, api: string): Promise<WatchdogReport> {
  if (lane !== 'agent1') throw new Error(`watchdog harness is agent1-only (got lane=${lane})`);
  const startedAt = new Date().toISOString();
  const tag = startedAt.replace(/[^0-9]/g, '').slice(0, 14);
  const rescueUnit = `pt-watchdog-rescue-${tag}`;
  const rescueMark = `/run/${rescueUnit}`;
  const notes: string[] = [
    'SIGSTOP leaves the CP process alive but unable to serve, matching the observed wedge class',
    'an independent 45s systemd rescue bounds a failed challenger and is excluded from self-heal',
  ];

  const initial = JSON.parse(await (async () => {
    const active = await ssh('cat /etc/platinum/cp-active');
    const unit = `platinum-control-plane@${active}.service`;
    const values = Object.fromEntries((await ssh(`systemctl show ${unit} -p MainPID -p WatchdogUSec -p NRestarts`))
      .split('\n').map((line) => line.split('=', 2) as [string, string]));
    const watchdogSec = parseSystemdDurationSec(values.WatchdogUSec);
    return JSON.stringify({ unit, pid: Number(values.MainPID), watchdogSec, restarts: Number(values.NRestarts) });
  })()) as { unit: string; pid: number; watchdogSec: number; restarts: number };
  if (!initial.pid) throw new Error(`active agent1 CP has no MainPID (${initial.unit})`);
  if (!(await publicHealthy(api))) throw new Error('agent1 public health was not green before fault injection');

  // This rescue is intentionally outside the stopped application cgroup. It
  // wakes/restarts only the exact original PID, so it cannot clobber a watchdog-
  // recovered replacement.
  const rescueScript = [
    `unit=${initial.unit}`,
    `old=${initial.pid}`,
    `mark=${rescueMark}`,
    'current=$(systemctl show "$unit" -p MainPID --value)',
    'if [ "$current" = "$old" ]; then',
    '  : > "$mark"',
    '  systemctl kill --kill-whom=main -s SIGCONT "$unit" || true',
    '  systemctl restart "$unit"',
    'fi',
  ].join('; ');
  const quotedRescue = `'${rescueScript.replaceAll("'", "'\\''")}'`;
  await ssh(`systemd-run --quiet --unit=${rescueUnit} --collect --on-active=45s /bin/bash -lc ${quotedRescue}`);

  const faultAt = performance.now();
  await ssh(`systemctl kill --kill-whom=main -s SIGSTOP ${initial.unit}`);
  console.error(`watchdog: SIGSTOP ${initial.unit} pid=${initial.pid}; waiting for application-supervised replacement`);

  let newPid: number | null = null;
  let publicHealthRestored = false;
  let publicHealthRtoSec: number | null = null;
  const deadline = faultAt + 70_000;
  try {
    while (performance.now() < deadline) {
      await sleep(1_000);
      const pid = Number(await ssh(`systemctl show ${initial.unit} -p MainPID --value`, 8_000).catch(() => '0'));
      if (pid && pid !== initial.pid && await publicHealthy(api)) {
        newPid = pid;
        publicHealthRestored = true;
        publicHealthRtoSec = Math.round((performance.now() - faultAt) / 100) / 10;
        break;
      }
    }
  } finally {
    // If neither watchdog nor scheduled rescue converged, recover synchronously.
    if (!publicHealthRestored) {
      await ssh(`systemctl kill --kill-whom=main -s SIGCONT ${initial.unit} || true; systemctl restart ${initial.unit}`, 60_000).catch(() => {});
      for (let i = 0; i < 30 && !publicHealthRestored; i++) {
        await sleep(1_000);
        publicHealthRestored = await publicHealthy(api);
      }
      const pid = Number(await ssh(`systemctl show ${initial.unit} -p MainPID --value`).catch(() => '0'));
      if (pid && pid !== initial.pid) newPid = pid;
    }
  }

  const rescueFired = (await ssh(`test -e ${rescueMark} && echo yes || echo no`)) === 'yes';
  await ssh(`systemctl stop ${rescueUnit}.timer ${rescueUnit}.service 2>/dev/null || true; rm -f ${rescueMark}`);
  let live = { ok: false, detail: 'public health never restored' };
  if (publicHealthRestored) {
    // /health can return before host heartbeats and placement have reconverged.
    // Recovery ends only when the customer path creates, execs, and deletes.
    while (performance.now() < deadline && !live.ok) {
      live = await liveness(p);
      if (!live.ok) await sleep(2_000);
    }
  }
  const rtoSec = live.ok ? Math.round((performance.now() - faultAt) / 100) / 10 : null;
  const processReplaced = newPid !== null && newPid !== initial.pid;
  const selfHealed = processReplaced && !rescueFired;
  const invariantHeld = selfHealed && publicHealthRestored && live.ok;
  if (rescueFired) notes.push('FAIL: the independent rescue fired; systemd/application watchdog did not self-heal before 45s');
  if (!processReplaced) notes.push('FAIL: the stopped CP process was not replaced');

  return {
    benchVersion: 7,
    layer: 'L3-chaos',
    case: 'cp-watchdog',
    lane: 'agent1',
    startedAt,
    unit: initial.unit,
    watchdogConfiguredSec: initial.watchdogSec,
    oldPid: initial.pid,
    newPid,
    processReplaced,
    rescueFired,
    selfHealed,
    publicHealthRtoSec,
    rtoSec,
    publicHealthRestored,
    livenessHeld: live.ok,
    livenessDetail: live.detail,
    invariantHeld,
    notes,
  };
}

export function parseSystemdDurationSec(value: string | undefined): number {
  const match = String(value ?? '').trim().match(/^([0-9]+(?:\.[0-9]+)?)(us|ms|s|min)?$/);
  if (!match) return 0;
  const amount = Number(match[1]);
  return amount * ({ us: 0.000001, ms: 0.001, s: 1, min: 60 }[match[2] ?? 'us'] ?? 0);
}
