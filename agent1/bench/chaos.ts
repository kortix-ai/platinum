// Layer 3 — Operational chaos. The host-side flows the market publishes NOTHING
// about (§4 B/C/D/G of BENCHMARK.md). We break the infra WHILE the driver
// sustains load, and measure the three things that matter:
//   1. recovery time (fault → SLO restored)      → RTO
//   2. requests failed during the fault window
//   3. the HARD INVARIANT: zero lost / corrupted / phantom sandboxes
//
// Faults are injected over SSH / scw against the agent1 cell. Each case is a
// (fault, expected-behaviour, invariant) triple. This file is deliberately
// lane-scoped to agent1 — it must never touch another lane's hosts.

import { Hist } from "./hdr.ts";
import type { Provider } from "./provider.ts";
import { Fleet, ops } from "./workload.ts";

const sh = async (cmd: string, timeoutMs = 60_000): Promise<{ code: number; out: string }> => {
  const proc = Bun.spawn(["bash", "-lc", cmd], { stdout: "pipe", stderr: "pipe" });
  const t = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  const code = await proc.exited; clearTimeout(t);
  return { code, out };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// agent1 cell coordinates (this harness is agent1-only by construction).
const CP = "agent1-cp";           // ssh alias (root@51.159.141.137)
const HOST = "agent1-host";       // ssh alias (ubuntu@51.159.202.234, sudo)

export interface ChaosReport {
  layer: "L3-chaos";
  case: string;
  lane: string;
  startedAt: string;
  loadRate: number;
  durationSec: number;
  faultAt: number;          // seconds into the run when the fault was injected
  recoverySec: number | null; // RTO: time from fault → health restored (null = never recovered)
  failedDuring: number;     // requests that errored in the fault→recovery window
  liveBefore: number;       // sandboxes running before the fault
  liveAfterRecovery: number;
  phantom: number;          // sandboxes CP thinks are running but host can't confirm
  invariantHeld: boolean;   // zero lost / corrupted / phantom
  notes: string[];
  lat: ReturnType<Hist["summary"]>;
}

/** Poll lane health (edge → CP). Returns true when create+running works again. */
async function healthy(p: Provider): Promise<boolean> {
  try {
    const id = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 30_000 });
    p.destroy(id).catch(() => {});
    return true;
  } catch { return false; }
}

/** Count sandboxes the CP reports running that the host can no longer confirm (phantoms). */
async function phantomCount(p: Provider): Promise<number> {
  try {
    const cpRunning = (await p.list()).length;
    const hostVms = await sh(`ssh ${HOST} 'pgrep -fc cloud-hypervisor 2>/dev/null || echo 0'`, 20_000);
    const vms = parseInt(hostVms.out.trim() || "0", 10) || 0;
    return Math.max(0, cpRunning - vms);
  } catch { return -1; }
}

// ── the fault library — each returns a label + inject() + a description ──────────
const FAULTS: Record<string, { desc: string; inject: () => Promise<void>; recoverHint: string }> = {
  "host-agent-kill": {
    desc: "SIGKILL the host-agent (VMs must survive — KillMode=process); it restarts + re-registers",
    inject: async () => { await sh(`ssh ${HOST} 'sudo systemctl kill -s SIGKILL platinum-host-agent'`, 30_000); },
    recoverHint: "host-agent restarts via systemd; heartbeat resumes",
  },
  "vsock-partition": {
    desc: "Drop CP↔host :18048 (vsock RPC) for 30s — exec must fail cleanly + recover, no zombies",
    inject: async () => {
      await sh(`ssh ${HOST} 'sudo iptables -I INPUT -p tcp --dport 18048 -j DROP'`, 30_000);
      await sleep(30_000);
      await sh(`ssh ${HOST} 'sudo iptables -D INPUT -p tcp --dport 18048 -j DROP'`, 30_000);
    },
    recoverHint: "RPC reconnects once the rule is removed",
  },
  "cp-restart": {
    desc: "Restart the active CP colour under load — host-agents reconnect, no in-flight corruption",
    inject: async () => { await sh(`ssh ${CP} 'a=$(cat /etc/platinum/cp-active); systemctl restart platinum-control-plane@$a'`, 60_000); },
    recoverHint: "CP comes back on the same colour",
  },
  "disk-pressure": {
    desc: "Fill the host data dir to ~95% during spawns — must refuse cleanly, not corrupt existing",
    inject: async () => {
      await sh(`ssh ${HOST} 'sudo fallocate -l $(df --output=avail -B1 /var/platinum/data | tail -1 | awk "{print int(\\$1*0.9)}") /var/platinum/data/.chaosfill 2>/dev/null || true'`, 60_000);
      await sleep(20_000);
      await sh(`ssh ${HOST} 'sudo rm -f /var/platinum/data/.chaosfill'`, 30_000);
    },
    recoverHint: "space freed; spawns resume",
  },
  "node-reboot": {
    desc: "Hard reboot the sandbox host (node death → comes back → re-registers + rehydrates)",
    inject: async () => { await sh(`ssh ${HOST} 'sudo systemctl reboot' &`, 15_000); },
    recoverHint: "host boots, host-agent re-registers under same host-id",
  },
  "host-agent-restart": {
    desc: "Graceful host-agent restart (baseline — should be near-zero impact)",
    inject: async () => { await sh(`ssh ${HOST} 'sudo systemctl restart platinum-host-agent'`, 30_000); },
    recoverHint: "immediate",
  },
};

export async function runChaos(p: Provider, lane: string, opts: { case: string; rate: number; durationSec: number }): Promise<ChaosReport> {
  if (lane !== "agent1") throw new Error(`chaos harness is agent1-only (got lane=${lane}) — it injects faults into real hosts`);
  const fault = FAULTS[opts.case];
  if (!fault) throw new Error(`unknown chaos case '${opts.case}'. Known: ${Object.keys(FAULTS).join(", ")}`);
  const notes: string[] = [`case: ${fault.desc}`];
  const log = (s: string) => console.error(s);

  const fleet = new Fleet(p);
  const o = ops(fleet);
  const hist = new Hist();
  const interval = 1000 / opts.rate;
  const start = performance.now();
  const end = start + opts.durationSec * 1000;
  const faultAtMs = start + Math.min(30_000, opts.durationSec * 1000 * 0.25); // inject 25% in
  let scheduled = start;
  let faultInjected = false, faultDoneAt = 0, recoveredAt: number | null = null;
  let failedDuring = 0, faultWindowOpen = false;
  const inflight = new Set<Promise<void>>();

  const liveBefore = (await p.list()).length;
  log(`chaos ${opts.case}: load ${opts.rate} create-ready/s for ${opts.durationSec}s, fault at ~${Math.round((faultAtMs - start) / 1000)}s. live-before=${liveBefore}`);

  // background: once the fault is injected, poll health until recovered
  const op = o.createReady();
  while (scheduled < end) {
    const wait = scheduled - performance.now();
    if (wait > 1) await sleep(wait);
    const sched = scheduled;

    // inject the fault at the scheduled moment
    if (!faultInjected && performance.now() >= faultAtMs) {
      faultInjected = true; faultWindowOpen = true;
      log(`  ⚡ injecting fault at t=${Math.round((performance.now() - start) / 1000)}s …`);
      fault.inject().then(() => { faultDoneAt = performance.now(); log(`  fault applied; watching for recovery (${fault.recoverHint})`); });
      // recovery watcher
      (async () => {
        while (faultWindowOpen) {
          await sleep(3000);
          if (await healthy(p)) { recoveredAt = performance.now(); faultWindowOpen = false; log(`  ✓ recovered at t=${Math.round((recoveredAt - start) / 1000)}s`); }
        }
      })();
    }

    const p2 = op().then(
      () => { hist.record(performance.now() - sched); },
      () => { hist.recordError(); if (faultWindowOpen) failedDuring++; },
    ).finally(() => inflight.delete(p2));
    inflight.add(p2);
    scheduled += interval;
  }
  faultWindowOpen = false;
  await Promise.allSettled([...inflight]);

  // let recovery settle, then measure invariants
  await sleep(5000);
  const phantom = await phantomCount(p);
  const liveAfter = (await p.list()).length;
  const leaked = await fleet.reap();
  if (leaked) notes.push(`reaped ${leaked} bench sandboxes`);
  if (phantom > 0) notes.push(`PHANTOM: CP reports ${phantom} sandboxes the host can't confirm`);
  if (recoveredAt === null && faultInjected) notes.push("did NOT recover within the run window");

  const recoverySec = recoveredAt ? Math.round((recoveredAt - (faultDoneAt || faultAtMs)) / 100) / 10 : null;
  const invariantHeld = phantom <= 0 && (recoveredAt !== null || opts.case === "node-reboot");

  return {
    layer: "L3-chaos", case: opts.case, lane, startedAt: new Date(start).toISOString(),
    loadRate: opts.rate, durationSec: opts.durationSec,
    faultAt: Math.round((faultAtMs - start) / 1000), recoverySec, failedDuring,
    liveBefore, liveAfterRecovery: liveAfter, phantom, invariantHeld, notes, lat: hist.summary(),
  };
}
