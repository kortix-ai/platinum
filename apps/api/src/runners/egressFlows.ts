// Runners: the producer side of onEgressSample. A host's flow sampler
// (hosts/host-agent/cmd/host-agent/netflows.go) records the internet
// destinations its guests open connections to, and every 30 s POSTs
// /internal/hosts/:id/egress-flows:
//
//   ask    sandboxes it holds that it has not classified yet. The answer,
//          `runners`, names the ones that are runner VMs; the host stops
//          recording the rest, and nothing of theirs ever leaves it.
//   flows  new (address, protocol, port) destinations of sandboxes this
//          answered as runner VMs, each passed to onEgressSample.
//
// A runner VM is a sandbox placed on the calling host whose create carried
// the runner's metadata key (image.ts RUNNER_NAME_KEY, written with the
// sandbox row, so it is there before the guest's first packet), an API runner
// VM (metadata runner=api, apiRunners.ts), or one a runner_vms row names.
// Flows of any other sandbox are ignored.
//
// The sampler sees addresses, not names: a pool is matched by the addresses
// its listed hosts resolve to (blocklist.ts). The region leader resolves them
// hourly; any other process answering this route keeps its own copy, resolved
// at most hourly and awaited (in the background check) while it has none.

import { z } from 'zod';
import { sql } from '../db/client';
import { poolAddresses, resolvePools } from './blocklist';
import { onEgressSample } from './abuseResponse';
import { RUNNER_NAME_KEY } from './image';
import { API_RUNNER_KEY, API_RUNNER_VALUE } from './apiRunners';
import type { Egress } from './blocklist';

const ASK_MAX = 1000;
const FLOWS_MAX = 5000;
const POOLS_EVERY_MS = 60 * 60_000;

export const EgressFlowsBody = z.object({
  ask: z.array(z.string().min(1).max(128)).max(ASK_MAX).nullish(),
  flows: z.array(z.object({
    sandboxId: z.string().min(1).max(128),
    ip: z.string().min(2).max(64),
    port: z.number().int().min(0).max(65535),
    proto: z.enum(['tcp', 'udp']),
  })).max(FLOWS_MAX).nullish(),
});
export type EgressFlows = z.infer<typeof EgressFlowsBody>;

/** Of `ids`, the runner VMs placed on `hostId`. */
export async function runnerSandboxesOn(hostId: string, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await sql<Array<{ id: string }>>`
    SELECT s.id FROM sandboxes s
     WHERE s.id IN ${sql([...ids])} AND s.host_id = ${hostId}
       AND (s.metadata ? ${RUNNER_NAME_KEY} OR s.metadata->>${API_RUNNER_KEY} = ${API_RUNNER_VALUE} OR EXISTS (SELECT 1 FROM runner_vms v WHERE v.sandbox_id = s.id))`;
  return new Set(rows.map(r => r.id));
}

let poolsAt = 0;
let resolving: Promise<unknown> | null = null;
/**
 * This process's copy of the pools' addresses: resolved at most hourly (once a
 * minute while DNS fails), awaited only while this process has none.
 */
async function poolsReady(now = Date.now()): Promise<void> {
  const have = poolAddresses().size > 0;
  if (!resolving && now - poolsAt >= (have ? POOLS_EVERY_MS : 60_000)) {
    poolsAt = now;
    resolving = resolvePools().catch(() => 0).finally(() => { resolving = null; });
  }
  if (!have && resolving) await resolving;
}

/** Tests: forget when the pools were last resolved here. */
export const resetEgressFlows = () => { poolsAt = 0; resolving = null; };

/**
 * One host report. Returns the runner VMs among the asked sandboxes, and how
 * many sandboxes' flows go to the abuse check. The checks run in the
 * background (stopping a job talks to GitHub; the host's tick must not wait);
 * `done` settles when they have.
 */
export async function ingestEgressFlows(hostId: string, body: EgressFlows, check = onEgressSample): Promise<{ runners: string[]; checked: number; done: Promise<void> }> {
  const ask = [...new Set(body.ask ?? [])];
  const flows = body.flows ?? [];
  const ids = [...new Set([...ask, ...flows.map(f => f.sandboxId)])];
  const runners = await runnerSandboxesOn(hostId, ids);
  const by = new Map<string, Egress[]>();
  for (const f of flows) {
    if (!runners.has(f.sandboxId)) continue;
    const xs = by.get(f.sandboxId) ?? [];
    xs.push({ ip: f.ip, port: f.port });
    by.set(f.sandboxId, xs);
  }
  const done = by.size ? (async () => {
    await poolsReady();
    for (const [id, egress] of by) {
      await check(id, egress).catch((e) => console.warn(`[runners] egress check ${id}: ${String(e?.message ?? e).slice(0, 200)}`));
    }
  })() : Promise.resolve();
  return { runners: ask.filter(id => runners.has(id)), checked: by.size, done };
}
