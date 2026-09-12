// Documents the guest-readiness gap surfaced by issue #337 (2026-08-02).
//
// A sandbox reaches — and holds — state='running' on the strength of ONE
// signal: the in-VM agent answered a vsock `ping` with {ok:true}. That proves
// the agent process is scheduled. It proves nothing about the workload the
// sandbox exists to run. After a memory restore (stop → start, or a
// capture='stateful' warm clone) the guest's processes come back mid-flight,
// and any of them may be wedged in a way a ping cannot see — a nested KVM
// guest whose vCPUs never resume, a daemon whose process-bound transport is
// stale, a socket whose peer is gone. The platform reports the box healthy
// throughout.
//
// The one richer signal that exists, `runtime_ready`, does not close this:
//   - it is hardcoded to a single URL (http://127.0.0.1:8000/kortix/health),
//     so every other image reports UNKNOWN (verified live: a generic Debian
//     template restores with runtimeReady:null);
//   - it is explicitly advisory — api/hosts.ts says "never flips state";
//   - pingInvm(), the function the reconciler/reaper actually calls, discards
//     it: the return type is 'alive' | 'guest-dead' | 'host-unreachable'.
//
// These tests are a FENCE, not a bug reproduction. They pin the current
// contract so that (a) it is discoverable, and (b) anything that widens
// readiness beyond the bare ping has to come here and say so.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..');
const INVM_AGENT = readFileSync(join(REPO, 'hosts/invm-agent/cmd/invm-agent/main.go'), 'utf8');
const VSOCKCLIENT = readFileSync(join(REPO, 'hosts/host-agent/cmd/host-agent/vsockclient.go'), 'utf8');
const PAUSE_GO = readFileSync(join(REPO, 'hosts/host-agent/cmd/host-agent/pause.go'), 'utf8');
const INVM_TS = readFileSync(join(import.meta.dir, 'invmAgent.ts'), 'utf8');
const HOSTS_TS = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');

test('the host-agent readiness gate is a vsock ping and nothing else', () => {
  const i = VSOCKCLIENT.indexOf('func waitForGuestReady');
  expect(i, 'waitForGuestReady must exist').toBeGreaterThan(-1);
  const body = VSOCKCLIENT.slice(i, VSOCKCLIENT.indexOf('\nfunc ', i + 10));
  expect(body.includes('Op: "ping"'), 'the gate sends op=ping').toBe(true);
  // Success is literally "the reply parsed and r.OK is true". No workload
  // probe, no port check, no user-supplied condition.
  expect(/rerr == nil && r\.OK/.test(body), 'success == a parsed ping with OK:true').toBe(true);
  for (const richer of ['RuntimeReady', 'runtime_ready', 'readyCmd', 'readyHttp']) {
    expect(body.includes(richer),
      `waitForGuestReady must not (yet) consult ${richer} — update this fence if that changes`).toBe(false);
  }
});

test('a memory restore reports running off that same bare ping', () => {
  // loadAndResume is the stop→start path: it CH --restores the memory image,
  // resumes, and the ONLY thing standing between that and state='running' is
  // waitForGuestReady. Every process in the image is presumed healthy.
  const i = PAUSE_GO.indexOf('func loadAndResume');
  expect(i).toBeGreaterThan(-1);
  const body = PAUSE_GO.slice(i);
  expect(body.includes('memory_restore_mode=ondemand'), 'restores the memory image').toBe(true);
  expect(body.includes('waitForGuestReady(sandboxID, 30*time.Second)'),
    'the post-restore gate is waitForGuestReady').toBe(true);
});

test('pingInvm collapses the guest to a tri-state and drops runtime_ready', () => {
  const i = INVM_TS.indexOf('export async function pingInvm');
  expect(i).toBeGreaterThan(-1);
  const body = INVM_TS.slice(i, INVM_TS.indexOf('\nexport ', i + 10));
  // The RPC is typed as {ok:boolean} — runtime_ready is on the wire but is
  // not even in the type, let alone the verdict.
  expect(body.includes('rpcJSON<{ ok: boolean }>'), 'the reply type is {ok:boolean}').toBe(true);
  expect(body.includes('runtime_ready'), 'runtime_ready is not consulted here').toBe(false);
  expect(/PingResult = 'alive' \| 'guest-dead' \| 'host-unreachable'/.test(INVM_TS),
    'the verdict has no "running but unusable" value').toBe(true);
});

test('runtime_ready is single-image (hardcoded URL) and cannot describe an arbitrary workload', () => {
  expect(INVM_AGENT.includes('const runtimeHealthURL = "http://127.0.0.1:8000/kortix/health"'),
    'the only app-level probe is one hardcoded URL').toBe(true);
  const i = INVM_AGENT.indexOf('func probeRuntimeReady');
  const body = INVM_AGENT.slice(i, INVM_AGENT.indexOf('\nfunc ', i + 10));
  // No listener at that URL → nil, i.e. UNKNOWN. Any image that is not the
  // one runtime this was written for is permanently UNKNOWN.
  expect(body.includes('return nil, ""'), 'a foreign image yields UNKNOWN, not a verdict').toBe(true);
  // There is no env knob / per-template override to point it elsewhere.
  expect(/os\.Getenv\([^)]*(?:HEALTH|READY|PROBE)/i.test(INVM_AGENT),
    'no configuration surface to retarget the probe').toBe(false);
});

test('runtime_ready is advisory — it never gates or flips sandbox state', () => {
  expect(HOSTS_TS.includes('All advisory — never flips state'),
    'hosts.ts states the advisory contract explicitly').toBe(true);
});

test('no pre-snapshot / post-restore guest hook exists anywhere in the lifecycle', () => {
  // The only capture-time readiness condition in the product is on the
  // TEMPLATE build path (seedBaker readyHttp / readyCmd, fed by
  // templates.captureCondition). It gates when a stateful template snapshot
  // is TAKEN. There is no counterpart for a per-sandbox snapshot/stop, and
  // no post-restore callback on any path.
  const SEED = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  expect(SEED.includes('readyCmd'), 'capture-time condition exists for stateful template builds').toBe(true);
  for (const src of [PAUSE_GO, VSOCKCLIENT, INVM_AGENT]) {
    for (const hook of ['postRestore', 'post_restore', 'onRestore', 'on_restore', 'preSnapshot', 'pre_snapshot']) {
      expect(src.includes(hook), `no ${hook} hook on the restore/stop path`).toBe(false);
    }
  }
});

test('a restored guest is handed no restore-generation signal', () => {
  // What the host DOES do to a guest after a memory restore: correct the
  // frozen wall clock, start an ICMP keepalive, and (clone path only) move
  // the IP/MAC. None of it is a durable, documented "you were restored,
  // generation N" marker a supervisor could poll — boot_id and /proc/uptime
  // are unchanged across a stop→start (verified live 2026-08-02).
  const SNAP = readFileSync(join(REPO, 'hosts/host-agent/cmd/host-agent/snapshot.go'), 'utf8');
  expect(SNAP.includes('func guestSyncClock'), 'clock resync is the only guest-visible side effect').toBe(true);
  // No generation counter is written into the guest, on any path.
  for (const marker of ['restore_generation', 'restoreGeneration', 'pt-restore-gen', '/run/pt-restore']) {
    expect(SNAP.includes(marker) || PAUSE_GO.includes(marker) || INVM_AGENT.includes(marker),
      `no ${marker} exposed to the guest`).toBe(false);
  }
  // The in-VM agent has no op a guest process could call to ask, either.
  expect(/case "restore_info"|case "generation"/.test(INVM_AGENT),
    'invm-agent exposes no restore-introspection op').toBe(false);
});
