// H3 deterministic host-cgroup OOM containment. A guest normally reaches its
// own kernel OOM before the host-side scope does, so this agent1-only guard
// joins a bounded allocator to one real VM scope. It proves that memcg OOM is
// atomic to that sandbox while a colocated neighbour and host agent survive.

import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Host = {
  id: string;
  state: string;
  public_ip?: string;
  proxy_reachable?: boolean;
  metadata?: Record<string, any>;
};

export interface OomContainmentReport {
  benchVersion: 21;
  layer: "L3-chaos";
  case: "h3-vm-cgroup-oom";
  lane: string;
  startedAt: string;
  targetHostId: string | null;
  targetIndex: number;
  victimId: string | null;
  neighbourId: string | null;
  scopeMemoryMaxBytes: number | null;
  scopeOomGroup: number | null;
  oomKillBefore: number | null;
  oomKillAfter: number | null;
  oomKillDelta: number | null;
  faultToAllocatorSec: number | null;
  allocatorToOomSec: number | null;
  oomToTerminalStateSec: number | null;
  victimTerminalState: string | null;
  victimConvergenceSec: number | null;
  victimConvergenceBoundSec: 30;
  victimConvergenceBoundHeld: boolean;
  neighbourProbeAttempts: number;
  neighbourProbeFailures: number;
  neighbourMarkerHeld: boolean;
  hostAgentPidBefore: number | null;
  hostAgentPidAfter: number | null;
  hostAgentSurvived: boolean;
  recoverySec: number | null;
  recoveryPlacedOnTarget: boolean;
  cleanupHeld: boolean;
  invariantHeld: boolean;
  notes: string[];
}

const elapsedSec = (from: number | null, to: number | null): number | null => {
  if (from === null || to === null || to < from) return null;
  return Math.round((to - from) / 100) / 10;
};

export function causalOomTimings(
  faultAt: number,
  allocatorAt: number | null,
  oomAt: number | null,
  terminalAt: number | null,
) {
  return {
    faultToAllocatorSec: elapsedSec(faultAt, allocatorAt),
    allocatorToOomSec: elapsedSec(allocatorAt, oomAt),
    oomToTerminalStateSec: elapsedSec(oomAt, terminalAt),
    victimConvergenceSec: elapsedSec(faultAt, terminalAt),
  };
}

export async function runOomContainment(
  p: Provider,
  lane: string,
  api: string,
  token: string,
  targetIndex: number,
): Promise<OomContainmentReport> {
  if (lane !== "agent1") throw new Error(`OOM containment harness is agent1-only (got lane=${lane})`);
  if (!Number.isInteger(targetIndex) || targetIndex < 0) throw new Error("target-index must be a non-negative integer");
  const report: OomContainmentReport = {
    benchVersion: 21,
    layer: "L3-chaos",
    case: "h3-vm-cgroup-oom",
    lane,
    startedAt: new Date().toISOString(),
    targetHostId: null,
    targetIndex,
    victimId: null,
    neighbourId: null,
    scopeMemoryMaxBytes: null,
    scopeOomGroup: null,
    oomKillBefore: null,
    oomKillAfter: null,
    oomKillDelta: null,
    faultToAllocatorSec: null,
    allocatorToOomSec: null,
    oomToTerminalStateSec: null,
    victimTerminalState: null,
    victimConvergenceSec: null,
    victimConvergenceBoundSec: 30,
    victimConvergenceBoundHeld: false,
    neighbourProbeAttempts: 0,
    neighbourProbeFailures: 0,
    neighbourMarkerHeld: false,
    hostAgentPidBefore: null,
    hostAgentPidAfter: null,
    hostAgentSurvived: false,
    recoverySec: null,
    recoveryPlacedOnTarget: false,
    cleanupHeld: false,
    invariantHeld: false,
    notes: [
      "the injector joins one existing pt-vm scope and allocates beyond that scope's real memory.max",
      "atomic containment requires memory.oom.group=1 in addition to observed victim-only failure",
    ],
  };

  const request = async (method: string, path: string, body?: unknown, timeoutMs = 60_000) => {
    const response = await fetch(api + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, ok: response.ok, data };
  };
  const hosts = async (): Promise<Host[]> => {
    const response = await request("GET", "/v1/admin/hosts");
    if (!response.ok || !Array.isArray(response.data)) throw new Error(`host inventory returned ${response.status}`);
    return response.data;
  };
  const setHostState = async (id: string, state: string) => {
    const response = await request("POST", `/v1/admin/hosts/${id}/state`, { state });
    if (!response.ok) throw new Error(`set host ${id} state=${state} returned ${response.status}`);
  };
  const ssh = async (
    ip: string,
    script: string,
    timeoutMs = 60_000,
    allowFailure = false,
    onStdoutLine?: (line: string) => void,
  ) => {
    if (!/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip)) throw new Error("unsafe agent1 host IP");
    const proc = Bun.spawn([
      "ssh", "-i", `${process.env.HOME}/.ssh/platinum_agent1_ed25519`,
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
      `ubuntu@${ip}`, "sudo", "bash", "-s",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(script);
    proc.stdin.end();
    const readStdout = async () => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let output = "";
      let pending = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        output += chunk;
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) onStdoutLine?.(line.trim());
      }
      const tail = decoder.decode();
      output += tail;
      pending += tail;
      if (pending) onStdoutLine?.(pending.trim());
      return output;
    };
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      readStdout(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    const output = stdout + stderr;
    if (code !== 0 && !allowFailure) throw new Error(`host command failed (${code}): ${output.trim().slice(0, 300)}`);
    return { code, output: output.trim() };
  };
  const waitFor = async <T>(timeoutMs: number, probe: () => Promise<T | null>): Promise<T | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe().catch(() => null);
      if (value !== null) return value;
      await sleep(500);
    }
    return null;
  };
  const parseKv = (output: string) => Object.fromEntries(output.split("\n")
    .map((line) => line.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean)
    .map((match: any) => [match[1], match[2]]));

  let originalHosts: Host[] = [];
  let target: Host | null = null;
  const owned = new Set<string>();
  const restoreStates = async () => {
    for (const host of originalHosts) {
      if (["ready", "draining", "quarantined"].includes(host.state)) {
        await setHostState(host.id, host.state).catch((error) => report.notes.push(`state restore ${host.id}: ${error.message}`));
      }
    }
  };

  try {
    originalHosts = await hosts();
    const ready = originalHosts
      .filter((host) => host.state === "ready" && host.proxy_reachable && host.public_ip)
      .sort((a, b) => a.id.localeCompare(b.id));
    if (ready.length < 2) throw new Error("H3 guard requires two ready, proxy-reachable agent1 hosts");
    if (targetIndex >= ready.length) throw new Error(`target-index ${targetIndex} exceeds ready host count ${ready.length}`);
    target = ready[targetIndex];
    report.targetHostId = target.id;
    if (target.metadata?.cordoned === "true") throw new Error("target host is already cordoned");
    if (target.metadata?.cgroupIsolation?.vmSlice !== true || Number(target.metadata?.cgroupIsolation?.uncappedVMs ?? -1) !== 0) {
      throw new Error("target does not report healthy per-VM cgroup isolation with zero uncapped VMs");
    }

    const templates = await request("GET", "/v1/templates");
    const template = Array.isArray(templates.data) ? templates.data.find((item: any) => item.state === "ready") : null;
    if (!template?.name) throw new Error("no ready lane template");
    const createBody = {
      template: template.name,
      type: "ephemeral",
      cpu: Math.max(1, Number(template.defaultCpu ?? 1)),
      ram_mb: Math.max(256, Number(template.defaultRamMb ?? 1024)),
      disk_gb: Math.max(2, Number(template.defaultDiskGb ?? 5)),
      metadata: { bench: "h3-vm-cgroup-oom", run: report.startedAt },
    };
    const quarantinePeers = async () => {
      for (const host of originalHosts) if (host.id !== target!.id && host.state === "ready") await setHostState(host.id, "quarantined");
    };
    const restorePeers = async () => {
      for (const host of originalHosts) if (host.id !== target!.id && host.state === "ready") await setHostState(host.id, "ready");
    };
    const createOnTarget = async (): Promise<string> => {
      const created = await request("POST", "/v1/sandboxes", createBody);
      if (!created.ok || !created.data?.id) throw new Error(`target create returned ${created.status}`);
      owned.add(created.data.id);
      const placed = created.data.host_id ?? created.data.hostId;
      if (placed !== target!.id) throw new Error(`expected placement on ${target!.id}, got ${placed ?? "unknown"}`);
      const running = await waitFor(120_000, async () => (await p.state(created.data.id)) === "running" ? true : null);
      if (!running) throw new Error(`sandbox ${created.data.id} did not reach running`);
      return created.data.id;
    };

    await quarantinePeers();
    const victim = await createOnTarget();
    const neighbour = await createOnTarget();
    report.victimId = victim;
    report.neighbourId = neighbour;
    await restorePeers();
    const seeded = await p.exec(neighbour, ["sh", "-c", "printf h3-neighbour > /root/.h3-neighbour; sync; cat /root/.h3-neighbour"]);
    if (seeded.code !== 0 || seeded.stdout.trim() !== "h3-neighbour") throw new Error("failed to seed neighbour marker");

    const identity = parseKv((await ssh(target.public_ip!, `set -euo pipefail
unit=$(systemctl list-units --type=scope --state=running --no-legend 'pt-vm-${victim}-*' | awk 'NR==1{print $1}')
test -n "$unit"
cg=$(systemctl show "$unit" -p ControlGroup --value)
test -n "$cg" && test -d "/sys/fs/cgroup$cg"
printf 'MEMORY_MAX=%s\n' "$(cat "/sys/fs/cgroup$cg/memory.max")"
printf 'OOM_GROUP=%s\n' "$(cat "/sys/fs/cgroup$cg/memory.oom.group")"
printf 'OOM_KILL=%s\n' "$(awk '$1=="oom_kill"{print $2}' "/sys/fs/cgroup$cg/memory.events")"
printf 'AGENT_PID=%s\n' "$(systemctl show platinum-host-agent -p MainPID --value)"
`)).output);
    report.scopeMemoryMaxBytes = Number(identity.MEMORY_MAX);
    report.scopeOomGroup = Number(identity.OOM_GROUP);
    report.oomKillBefore = Number(identity.OOM_KILL);
    report.hostAgentPidBefore = Number(identity.AGENT_PID);
    if (!Number.isFinite(report.scopeMemoryMaxBytes) || report.scopeMemoryMaxBytes <= 0) throw new Error("victim scope has no finite memory.max");

    const faultAt = Date.now();
    let allocatorObservedAt: number | null = null;
    let oomObservedAt: number | null = null;
    let terminalObservedAt: number | null = null;
    const injection = ssh(target.public_ip!, `set -uo pipefail
unit=$(systemctl list-units --type=scope --state=running --no-legend 'pt-vm-${victim}-*' | awk 'NR==1{print $1}')
test -n "$unit" || { echo 'ERROR=victim scope missing'; exit 20; }
cg=$(systemctl show "$unit" -p ControlGroup --value)
dir="/sys/fs/cgroup$cg"
test -d "$dir" || { echo 'ERROR=victim cgroup missing'; exit 21; }
before=$(awk '$1=="oom_kill"{print $2}' "$dir/memory.events")
limit=$(cat "$dir/memory.max")
obs="/run/pt-bench-h3-${victim}"
rm -f "$obs"
(
  for _ in $(seq 1 1200); do
    if [ -r "$dir/memory.events" ]; then
      current=$(awk '$1=="oom_kill"{print $2}' "$dir/memory.events")
      if [ "$current" -gt "$before" ]; then
        printf 'OOM_KILL_AFTER=%s\n' "$current" | tee "$obs"
        exit 0
      fi
    fi
    sleep 0.05
  done
  printf 'OOM_KILL_AFTER=%s\n' "$before" > "$obs"
) & observer=$!
set +e
printf 'ALLOCATOR_STARTED=1\n'
python3 - "$dir" "$limit" <<'PY'
import os, sys, time
directory, limit = sys.argv[1], int(sys.argv[2])
with open(directory + "/cgroup.procs", "w") as handle:
    handle.write(str(os.getpid()))
chunks = []
target = limit + 536870912
allocated = 0
while allocated < target:
    block = bytearray(16777216)
    for offset in range(0, len(block), 4096):
        block[offset] = 1
    chunks.append(block)
    allocated += len(block)
time.sleep(30)
PY
trigger_rc=$?
set -e
wait "$observer" || true
cat "$obs" 2>/dev/null || printf 'OOM_KILL_AFTER=%s\n' "$before"
printf 'TRIGGER_RC=%s\n' "$trigger_rc"
printf 'UNIT_ACTIVE=%s\n' "$(systemctl is-active "$unit" 2>/dev/null || true)"
rm -f "$obs"
`, 120_000, true, (line) => {
      if (line === "ALLOCATOR_STARTED=1" && allocatorObservedAt === null) allocatorObservedAt = Date.now();
      if (/^OOM_KILL_AFTER=\d+$/.test(line) && oomObservedAt === null) oomObservedAt = Date.now();
    });

    let injectionDone = false;
    let terminal: string | null = null;
    injection.then(() => { injectionDone = true; });
    const convergenceDeadline = faultAt + 30_000;
    while (!injectionDone && Date.now() < convergenceDeadline) {
      report.neighbourProbeAttempts++;
      const [result, victimState] = await Promise.all([
        p.exec(neighbour, ["sh", "-c", "cat /root/.h3-neighbour"]).catch(() => null),
        p.state(victim).catch(() => null),
      ]);
      if (!result || result.code !== 0 || result.stdout.trim() !== "h3-neighbour") report.neighbourProbeFailures++;
      if (!terminal && victimState && ["failed-start", "failed"].includes(victimState)) {
        terminal = victimState;
        terminalObservedAt = Date.now();
      }
      await sleep(250);
    }
    const injected = await injection;
    const evidence = parseKv(injected.output);
    report.oomKillAfter = Number(evidence.OOM_KILL_AFTER);
    report.oomKillDelta = report.oomKillAfter - report.oomKillBefore;
    report.notes.push(`injector exit=${injected.code} trigger_rc=${evidence.TRIGGER_RC ?? "unknown"} unit_active=${evidence.UNIT_ACTIVE ?? "unknown"}`);

    if (!terminal && Date.now() < convergenceDeadline) {
      terminal = await waitFor(convergenceDeadline - Date.now(), async () => {
        const state = await p.state(victim);
        return ["failed-start", "failed"].includes(state) ? state : null;
      });
      if (terminal) terminalObservedAt = Date.now();
    }
    // Preserve a late terminal observation as diagnostic evidence after the
    // bound, but never turn it into a pass: victimConvergenceBoundHeld below
    // still compares the end-to-end clock with the unchanged 30-second gate.
    if (!terminal) {
      const lateState = await p.state(victim).catch(() => null);
      if (lateState && ["failed-start", "failed"].includes(lateState)) {
        terminal = lateState;
        terminalObservedAt = Date.now();
      }
    }
    report.victimTerminalState = terminal;
    Object.assign(report, causalOomTimings(faultAt, allocatorObservedAt, oomObservedAt, terminalObservedAt));
    report.victimConvergenceBoundHeld = report.victimConvergenceSec !== null &&
      report.victimConvergenceSec <= report.victimConvergenceBoundSec;
    if (oomObservedAt !== null && terminalObservedAt !== null && report.oomToTerminalStateSec === null) {
      report.notes.push("terminal state was observed before the streamed host OOM marker; transport ordering prevents a causal split");
    }

    const finalNeighbour = await p.exec(neighbour, ["sh", "-c", "cat /root/.h3-neighbour"]).catch(() => null);
    report.neighbourMarkerHeld = report.neighbourProbeAttempts > 0 && report.neighbourProbeFailures === 0 &&
      finalNeighbour?.code === 0 && finalNeighbour.stdout.trim() === "h3-neighbour";
    const agentAfter = parseKv((await ssh(target.public_ip!, `set -e
printf 'AGENT_PID=%s\n' "$(systemctl show platinum-host-agent -p MainPID --value)"
printf 'AGENT_ACTIVE=%s\n' "$(systemctl is-active platinum-host-agent)"
`)).output);
    report.hostAgentPidAfter = Number(agentAfter.AGENT_PID);
    report.hostAgentSurvived = agentAfter.AGENT_ACTIVE === "active" && report.hostAgentPidAfter === report.hostAgentPidBefore;

    const recoveryAt = Date.now();
    await quarantinePeers();
    const recovered = await createOnTarget();
    const recoveredExec = await p.exec(recovered, ["sh", "-c", "printf h3-recovered"]);
    report.recoveryPlacedOnTarget = recoveredExec.code === 0 && recoveredExec.stdout === "h3-recovered";
    report.recoverySec = Math.round((Date.now() - recoveryAt) / 100) / 10;
    await restorePeers();

    report.invariantHeld = report.scopeOomGroup === 1 && (report.oomKillDelta ?? 0) > 0 &&
      report.victimTerminalState !== null && report.victimConvergenceBoundHeld && report.neighbourMarkerHeld &&
      report.hostAgentSurvived && report.recoveryPlacedOnTarget;
  } catch (error: any) {
    report.notes.push(`failure: ${error?.message ?? String(error)}`);
  } finally {
    await restoreStates();
    await Promise.allSettled([...owned].map((id) => p.destroy(id)));
    const live = await p.list().catch(() => []);
    report.cleanupHeld = ![...owned].some((id) => live.includes(id));
    if (!report.cleanupHeld) report.invariantHeld = false;
  }
  return report;
}
