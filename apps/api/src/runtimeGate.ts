// Refuse an operation a sandbox's RUNTIME never claimed to support.
//
// Every lifecycle route in api/sandboxes.ts was written when every sandbox was a
// microVM, so each one assumes a shell, a filesystem and a vsock agent. A cell
// offers none of those: it declares exec/pty/files/snapshot false (see
// runtimes.ts). Without this gate, POST /:id/exec
// on a cell would hand a tenant a shell inside a runner whose only product
// surface is HTTP, and the caller would have no way to learn that the operation
// was never part of the runtime. (The guest itself does run invm-agent —
// template-from-docker.sh injects it into every rootfs, and it answers the
// reconciler's ping for a cell — which is what lets /:id/logs read a fixed file
// through the same transport without being /exec. See src/sandboxLogs.ts.)
//
// ONE TABLE, not fifteen route edits. A per-route check is fifteen chances to
// forget one, and the one that gets forgotten is the one that hangs.
//
// THIS GATE DELIBERATELY DIFFERS FROM scopes.ts, and the difference is not an
// oversight. That gate faces the same hazard — it and Hono's router can read
// different strings for one request — and answers it by REFUSING any path
// containing `%` or a dot segment, because "decoding makes this gate's
// correctness depend on reproducing another component's decoder exactly,
// forever". That reasoning is right for it: it reads
// `new URL(c.req.url).pathname`, which is a DIFFERENT string from the router's.
//
// This gate reads `c.req.path` — the string Hono itself routes on. There is no
// decoder to reproduce and no second reading to diverge from, so the gate and
// the router agree by construction rather than by policy. That is why it does
// not also refuse `%`, and runtimeGate.routing.test.ts pins the property over a
// real socket so a future reader does not "fix" this to match the other file.
import { RUNTIMES, DEFAULT_RUNTIME, type RuntimeCapabilities } from './runtimes';

interface GatedRoute {
  // Matched against the path AFTER the router's mount prefix, i.e. `/:id/...`.
  test: RegExp;
  cap: keyof RuntimeCapabilities;
  // What the caller was trying to do, in words, for the error body.
  what: string;
}

// Ordered: the first match wins, so the more specific patterns come first.
//
// Only routes that let the CALLER act on the guest are here. /:id itself,
// /:id/state and the billing/metadata routes read control-plane rows; /:id/logs
// reads a platform-chosen file through invm-agent (src/sandboxLogs.ts). All are
// meaningful for every runtime, so gating them would refuse things that work.
export const GATED_ROUTES: ReadonlyArray<GatedRoute> = [
  { test: /^\/[^/]+\/(exec|run-code)$/,        cap: 'exec',     what: 'running a command' },
  // A background process is a command like /exec, started through the guest's
  // proc_start: same shell, same root, same guest. It was missing from this
  // table, so on a cell POST /:id/processes ran any command the caller sent,
  // as root inside the runner: celld's environment (its operator token) is
  // readable there, and with it the internal listener's /do/<id> serves every
  // Durable Object of the Worker. Every /processes path is gated: the list,
  // logs, stdin and signal routes only act on processes this route started.
  { test: /^\/[^/]+\/processes(\/|$)/,         cap: 'exec',     what: 'running a process' },
  // A schedule runs its command as a managed process (sandboxSchedules.ts).
  { test: /^\/[^/]+\/schedules(\/|$)/,         cap: 'exec',     what: 'scheduling a process' },
  // Computer use runs xdotool and scrot in the guest through the same exec (computer/actions.ts).
  { test: /^\/[^/]+\/computer(\/|$)/,          cap: 'exec',     what: 'driving the desktop' },
  { test: /^\/[^/]+\/terminal(\/|$)/,          cap: 'pty',      what: 'an interactive terminal' },
  { test: /^\/[^/]+\/files(\/|$)/,             cap: 'files',    what: 'filesystem access' },
  // Writes /root/.ssh/authorized_keys into the guest: a file write, and a
  // standing shell for whoever holds the key.
  { test: /^\/[^/]+\/ssh-keys$/,                cap: 'files',    what: 'installing SSH keys' },
  { test: /^\/[^/]+\/snapshots?(\/|$)/,        cap: 'snapshot', what: 'snapshots' },
  { test: /^\/[^/]+\/archive$/,                cap: 'snapshot', what: 'archiving' },
  { test: /^\/[^/]+\/restore$/,                cap: 'snapshot', what: 'restoring a snapshot' },
  // FORK AND CLONE ARE NOT CONVENIENCE ROUTES FOR A CELL — THEY ARE THE
  // SPLIT-OWNERSHIP HAZARD.
  //
  // Both copy a running sandbox's memory and disk into a NEW one. For a microVM
  // that is the product. For a cell it produces a second celld node carrying the
  // parent's node identity and pointed at the parent's bucket prefix — two nodes
  // owning one cell, which is the exact condition celld's startup probe exists
  // to refuse, and which it calls out in its own words: "the store accepts
  // If-Match / If-None-Match and does not enforce it, SO TWO NODES CAN OWN ONE
  // CELL."
  //
  // The child would also boot holding the PARENT's storage credential, baked
  // into the snapshot's environment and bound to the parent's guest address —
  // so the gateway would refuse it, and the visible symptom would be a
  // permissions error rather than the ownership split underneath.
  //
  // Gated on `snapshot`, which a cell already declares false, because that is
  // what both routes do: LTX replication is already a continuous snapshot, and
  // a second one taken at the VM level is a stale duplicate of state the bucket
  // already holds.
  { test: /^\/[^/]+\/fork$/,                   cap: 'snapshot', what: 'forking' },
  { test: /^\/[^/]+\/clone$/,                  cap: 'snapshot', what: 'cloning' },
  // restore-from-backup is deliberately NOT here. A backup is an S3 tarball of
  // the sandbox, a different mechanism from the `snapshot` capability, and it
  // restores IN PLACE — same sandbox id, so no second node and no split
  // ownership. For a cell it is merely pointless rather than dangerous: celld's
  // state lives in the bucket, so the restored rootfs reads current state
  // anyway. Gating it under `snapshot` would conflate two mechanisms, and an
  // existing test correctly calls it a control-plane route.
  { test: /^\/[^/]+\/resize$/,                 cap: 'resize',   what: 'resizing' },
  { test: /^\/[^/]+\/volumes(\/|$)/,           cap: 'volumes',  what: 'volume attachment' },
];

// requiredCapability answers "what must this runtime support for this path to
// mean anything", or null when the path does not touch the guest.
export function requiredCapability(path: string): GatedRoute | null {
  for (const r of GATED_ROUTES) {
    if (r.test.test(path)) return r;
  }
  return null;
}

interface RuntimeRefusal {
  status: 501;
  body: { error: string; code: 'runtime_capability_unsupported'; runtime: string; capability: string };
}

// runtimeRefusal returns the refusal a request deserves, or null to proceed.
//
// FAIL-OPEN on an unknown runtime, deliberately. A row carrying a runtime this
// build does not know is a rollback, not an attack: the previous version served
// it, and refusing every operation on it would turn a rollback into an outage.
// The create path is where an unknown runtime is rejected (400), and it is the
// right place — there, refusing costs one create instead of every request to
// every existing sandbox.
export function runtimeRefusal(path: string, runtimeKey: string | null | undefined): RuntimeRefusal | null {
  const gate = requiredCapability(path);
  if (!gate) return null;
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  const def = RUNTIMES[runtime];
  if (!def) return null;
  if (def.capabilities[gate.cap]) return null;
  return {
    status: 501,
    body: {
      error: `runtime '${runtime}' (${def.label}) does not support ${gate.what}`,
      code: 'runtime_capability_unsupported',
      runtime,
      capability: gate.cap,
    },
  };
}


// ── create-time capabilities ────────────────────────────────────────────────
//
// GATED_ROUTES covers operations on an EXISTING sandbox. Two capabilities are
// decided at create instead, and nothing was checking either:
//
//   gpu          a cell declares gpu:false, and the only GPU check on the
//                create path is an ORG ACCESS gate. A GPU-enabled org could
//                attach a scarce passthrough device to a runtime with no GPU
//                path at all — celld runs V8 isolates — wasting the hardware
//                and putting it on the bill.
//
//   customImage  a cell declares customImage:false. An inline `image:` was
//                refused, but only AFTER the build ran, by the template
//                allowlist and with a message about templates rather than about
//                the image the caller actually asked for. The platform did
//                minutes of real work and then said no.
//
// Both are the same failure as the billing declaration next door: a registry
// entry that other code is meant to branch on, which nothing branches on.

interface CreateRefusal {
  status: 400;
  body: { error: string; code: string; runtime: string; capability: keyof RuntimeCapabilities };
}

/** True for a non-empty `volumes` value in either accepted shape (array or map). */
function asksForVolumes(volumes: unknown): boolean {
  if (Array.isArray(volumes)) return volumes.length > 0;
  return volumes != null && typeof volumes === 'object' && Object.keys(volumes).length > 0;
}

export function createCapabilityRefusal(
  runtimeKey: string | null | undefined,
  req: { gpus?: number | null; image?: unknown; volumes?: unknown; rootVolume?: unknown; sshKeys?: unknown },
): CreateRefusal | null {
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  const def = RUNTIMES[runtime];
  // Unknown runtime: the create path rejects it separately, and refusing here
  // too would answer with the wrong error.
  if (!def) return null;

  if ((req.gpus ?? 0) > 0 && !def.capabilities.gpu) {
    return {
      status: 400,
      body: {
        error: `runtime '${runtime}' (${def.label}) cannot use a GPU`,
        code: 'runtime_capability_unsupported',
        runtime,
        capability: 'gpu',
      },
    };
  }
  // A cell declares volumes:false, and nothing used to enforce it: the create
  // path parsed and mounted `volumes` whatever the runtime, and the host mounts
  // a disk into any guest. Nothing in a cell can use one (Worker code has a
  // virtual filesystem, celld gives containers no mounts), so a mount there is
  // a disk nobody reads and a volume slot held for nothing.
  if ((asksForVolumes(req.volumes) || (req.rootVolume != null && req.rootVolume !== false)) && !def.capabilities.volumes) {
    return {
      status: 400,
      body: {
        error: `runtime '${runtime}' (${def.label}) does not support volume attachment`,
        code: 'runtime_capability_unsupported',
        runtime,
        capability: 'volumes',
      },
    };
  }
  // A create's `ssh_keys` are written to /root/.ssh/authorized_keys after boot:
  // the same guest file write POST /:id/ssh-keys is gated for (files).
  if (Array.isArray(req.sshKeys) && req.sshKeys.length > 0 && !def.capabilities.files) {
    return {
      status: 400,
      body: {
        error: `runtime '${runtime}' (${def.label}) does not take SSH keys: it has no shell or filesystem to log in to`,
        code: 'runtime_capability_unsupported',
        runtime,
        capability: 'files',
      },
    };
  }
  if (req.image != null && !def.capabilities.customImage) {
    return {
      status: 400,
      body: {
        error: `runtime '${runtime}' (${def.label}) does not support inline images; use a template that provides it`,
        code: 'runtime_capability_unsupported',
        runtime,
        capability: 'customImage',
      },
    };
  }
  return null;
}
