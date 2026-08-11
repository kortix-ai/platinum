// Workload profiles + the canonical agent trace. These are the units of work the
// driver assigns to sandboxes. The headline is `agentTrace`: create → exec×k →
// fork×n → snapshot → destroy — the real shape of AI-agent traffic, so a "scale"
// number maps to customer value instead of a synthetic op.

import type { Provider, SandboxSpec } from "./provider.ts";

/** Tracks every sandbox created during a run so nothing leaks — a benchmark that
 *  leaks capacity has failed regardless of its numbers. */
export class Fleet {
  private ids = new Set<string>();
  constructor(public p: Provider) {}
  track(id: string) { this.ids.add(id); return id; }
  untrack(id: string) { this.ids.delete(id); }
  async reap(): Promise<number> {
    const all = new Set(this.ids);
    // also sweep anything the provider still lists (belt-and-suspenders)
    try { for (const id of await this.p.list()) all.add(id); } catch {}
    let n = 0;
    await Promise.allSettled([...all].map((id) => this.p.destroy(id).then(() => { n++; this.ids.delete(id); }, () => {})));
    return n;
  }
  count() { return this.ids.size; }
}

const SPEC: SandboxSpec = { cpu: 1, ram_mb: 1024, disk_gb: 5 };

/** One canonical agent session. Returns nothing; throws on failure so the driver records it. */
export async function agentTrace(fleet: Fleet, opts?: { execs?: number; forks?: number; snapshot?: boolean }): Promise<void> {
  const p = fleet.p;
  const execs = opts?.execs ?? 5, forks = opts?.forks ?? 1;
  const id = fleet.track(await p.create(SPEC, { waitReady: true, timeoutMs: 120_000 }));
  try {
    for (let i = 0; i < execs; i++) await p.exec(id, ["sh", "-c", `echo step${i} && :`]);
    const children: string[] = [];
    for (let i = 0; i < forks; i++) { const f = await p.fork(id).catch(() => null); if (f) children.push(fleet.track(f)); }
    if (opts?.snapshot) await p.snapshot(id).catch(() => {});
    await Promise.allSettled(children.map((c) => { p.destroy(c); fleet.untrack(c); }));
  } finally {
    await p.destroy(id).catch(() => {}); fleet.untrack(id);
  }
}

/** Named op factories the ramp/scale tests fire open-loop. Each returns a `() => Promise<void>`
 *  that throws on error. Destroy is done in the background so it never inflates the measured latency. */
export function ops(fleet: Fleet) {
  const p = fleet.p;
  const bgDestroy = (id: string) => { p.destroy(id).catch(() => {}); fleet.untrack(id); };
  return {
    // Scale test: allocate + readiness (the ComputeSDK metric). Destroy async.
    createReady: () => async () => {
      const id = fleet.track(await p.create(SPEC, { waitReady: true, timeoutMs: 120_000 }));
      bgDestroy(id);
    },
    // Allocate only (create returns, don't wait for running) — the raw admission-rate test.
    createOnly: () => async () => {
      const id = fleet.track(await p.create(SPEC, { waitReady: false, timeoutMs: 60_000 }));
      bgDestroy(id);
    },
    // Full agent session as the load unit.
    session: () => async () => { await agentTrace(fleet); },
  };
}

/** Workload mix descriptor (for reporting what was driven). */
export const MIX = {
  "agent-trace": "create → exec×5 → fork×1 → destroy (the AI-agent pattern)",
  "create-ready": "cold create → running (allocate+readiness)",
  "create-only": "allocate only (admission rate)",
};
