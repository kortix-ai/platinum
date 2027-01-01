// Seed baker — bakes warm SNAPSHOT FILES for stateful templates and keeps
// them present on every ready host. NO POOLS: nothing idles, zero pre-booted
// spares (hard product rule, 2026-06-10). A "bake" boots one short-lived
// builder VM, waits for the template's capture condition, snapshots the
// RUNNING VM to disk, and deletes the builder. Spawns CoW-fork the snapshot
// on demand (sandboxes.ts restore path) — create→running ~0.4s, fully-ready
// kortix runtime ~0.9s.

import { db } from "./db/client";
import { dbGlobal } from "./db/global";
import { residencyFor } from "./templateResidency";
import { publicRegionForDatacenter } from "./regions";
import { PT_REGION } from "./cpRegion";
import { sandboxes, templates, hostCommands, hosts } from "./db/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { schedule, scheduleOnHost } from "./scheduler";
import { K, browserBurstOrgs, cfgBool, browserBurstVcpusFor, browserProxyPrestartEnabled, browserTemplateDensifyEnabled, burstColdPayloadOf, burstRamOf, cfgNumber, guestSrsoMicrocodeEnabled, orgDefaultTemplate, orgGrantedPools, orgSpecLimits, sandboxBurstColdPayload, sandboxBurstOrgs, sandboxBurstRamDefaultTemplateOnly, sandboxBurstRamMbFor, sandboxBurstVcpusFor, templateCompactEnabled, templateDensifyEnabled, templatePageCacheWarmCmd, templateZeroHolesEnabled } from "./config";
import { GENERAL_POOL } from "./hostPools";
import { ALL_BROWSER_TEMPLATE_PREFIXES, BROWSER_KINDS, BROWSER_VCPUS, PROXY_PRESTART_ENV, browserSpec, type BrowserVcpu } from "./browsers/image";

import { resolveRegionToDatacenters } from "./regions";
import { enqueueHostCommand } from "./hostCommandPolicy";
import { regionScope } from "./regionSql";
import { wakeHost } from "./commandWake";
import { SANDBOX_PINS_TEMPLATE } from "./templatePins";
import { creditGateBlockReason, type GateBlockReason } from "./billingGate";
import { warmBrowserTemplates } from "./browsers/currentTemplates";
import { LIVE_TEMPLATE_PREFIX } from "./browsers/liveTemplate";

export const BUILDER_ORG_ID = "org_pool_warm_internal"; // value kept for existing DB rows

// The host pools a template's warm snapshot may be baked in (hostPools.ts): the
// general fleet, plus any dedicated pool the template's OWNER is granted. A bake
// exists so that the owner's spawns restore warm; a pool its sandboxes can never
// land in gains nothing from the snapshot and pays a builder VM for it.
//
// PROD 2026-10-15: the baker selected every ready host, so the moment a 'fast'
// host (granted to one org) joined, it booted Kortix's two stateful seeds there
// every ~6 minutes. All 15 failed ("in-VM agent didn't respond across 4 boot
// attempts" — the seeds carry 6.8.0-88 modules, the host boots 6.8.0-100) in
// under an hour, and they slow_boot-cordoned a host no customer had used yet.
export function bakePoolsFor(orgId: string | null | undefined): string[] {
  return [GENERAL_POOL, ...orgGrantedPools(orgId).filter((p) => p !== GENERAL_POOL)];
}

/** Which template row a bake boots. A stateful config names its template by
 *  id. Before, the bake picked "the newest ready template with this NAME" across
 *  every org: names are unique only per org, so another org that derived a
 *  template under a victim's stateful template name had ITS image booted with
 *  the victim's capture_env (readable by that image) and saved as the victim's
 *  stateful-<id> snapshot, which the victim's spawns then restore. The static
 *  and dynamic pools are platform configs: they bake only an org-less (global)
 *  template of that name, which no tenant can create. */
export function bakeSourceWhere(cfg: { template: string; templateId?: string }) {
  return cfg.templateId
    ? and(eq(templates.id, cfg.templateId), eq(templates.state, "ready"))
    : and(eq(templates.name, cfg.template), eq(templates.state, "ready"), isNull(templates.orgId));
}

/** The hosts (of `candidates`) the bake loop may build `cfg`'s snapshot on:
 *  those in bakePoolsFor(its owner). Resolves the template exactly as
 *  buildSnapshotTemplate does (bakeSourceWhere). */
export async function bakeHostIdsFor(
  cfg: { template: string; templateId?: string },
  candidates: Array<{ id: string; pool: string | null }>,
): Promise<string[]> {
  const [owner] = await db.select({ orgId: templates.orgId }).from(templates)
    .where(bakeSourceWhere(cfg))
    .orderBy(sql`created_at DESC`)
    .limit(1);
  const pools = bakePoolsFor(owner?.orgId);
  return candidates.filter((h) => pools.includes(h.pool ?? GENERAL_POOL)).map((h) => h.id);
}

type SnapshotConfig = {
  template: string;     // template name (kernel + rootfs)
  cpu: number;
  ramMb: number;
  diskGb: number;
  snapshotName: string; // file-system identifier for the snapshot template (one per cfg)
  // Optional env vars baked into the builder so the snapshot captures a VM
  // running with the right config. Kortix needs KORTIX_ENABLE_INNER_DOCKER=0
  // to skip the broken DinD path on Firecracker microVMs.
  envVars?: Record<string, string>;
  // Optional: an HTTP path inside the guest that must return 2xx before the
  // builder VM is snapshotted. Without this, the snapshot happens as soon as
  // vsock RPC is up — which is fine for pt-base but NOT for images like
  // Kortix where the user-facing service (s6 → opencode → kortix-master) needs
  // an extra ~30 s before /kortix/health flips to runtimeReady=true.
  readyHttp?:  { port: number; path: string; timeoutSec: number };
  // Synthesized from a template with capture='stateful'; spawn-side
  // restore is gated on PT_STATEFUL_TEMPLATES (separate from ondemand_restore).
  stateful?: boolean;
  // The id of the template this stateful snapshot belongs to. The resolution
  // map AND the spawn-site restore gate key on THIS, never the shared template
  // NAME: templates.name is only per-org unique (templates_org_name_live_idx), so
  // two orgs' same-named ready stateful templates would otherwise alias in a
  // by-name map and a spawn could restore the OTHER org's snapshot — its rootfs,
  // guest RAM, and baked captureEnv (cross-org disclosure). Set for stateful
  // configs only (statefulCfgFor); undefined for the static/dynamic pools.
  templateId?: string;
  // The org that owns the template (stateful configs only). Its credit and its
  // share of the builders bound the bake (bakeOwner, takeOrgBuilder); null or
  // undefined is a platform template, never held.
  ownerOrgId?: string | null;
  // Optional capture condition expressed as a shell command (alternative to
  // readyHttp): the builder is snapshotted once this exits 0. e.g.
  // "test -f /run/ready". Polled via /exec.
  readyCmd?: string;
  readyCmdTimeoutSec?: number;  // default 180
  // A burst capture (burstSnapshotConfigs): the vCPUs its builder boots with, and so every restore of it
  // has, above `cpu`. `cpu` stays what a create asks and is charged, and what the restore gate matches
  // (sandboxes.ts); the restore names these vCPUs to the host (cpuMax), which caps the VM at them and
  // weighs it as `cpu` (host-agent cpu_burst.go). Unset for every other config: captured at `cpu`.
  vcpus?: number;
  // A burst RAM capture (burstSnapshotConfigs, limits.org_overrides[org].sandboxBurstRamMb): the MiB its builder
  // boots with, and so every restore of it has, above `ramMb`. `ramMb` stays the template's (what the restore gate
  // matches against the create's ask); the restore names these MiB to the host (its ramMb) and the create was
  // placed and admitted at them (sandboxes.ts). Unset for every other config: captured at `ramMb`.
  burstRamMb?: number;
};

/** A burst capture (burstSnapshotConfigs, browserBurstSnapshotConfigs): taken at more vCPUs or more RAM than its
 *  template's own size. Its builder needs a host that runs burst VMs, and one that keeps failing is given up, never
 *  the template. */
export function isBurstCapture(cfg: Pick<SnapshotConfig, 'vcpus' | 'burstRamMb'>): boolean {
  return !!(cfg.vcpus || cfg.burstRamMb);
}

// DEPRECATION DEBT: the two hardcoded kortix entries below predate stateful
// capture. The generic, client-agnostic replacement is capture='stateful' on
// the template itself (settable via /from-build and /derive) — any tenant
// gets identical warm-bake behavior with zero platform changes. Remove these
// once kortix's flows are confirmed off them.
const SNAPSHOT_CONFIGS: SnapshotConfig[] = [
  // NOTE: no pt-base entry. The legacy one (1c/256M, "warm-base-256")
  // referenced a template generation that no longer exists; worse, a
  // SNAPSHOT_CONFIGS entry OVERRIDES the template's own defaults in the create
  // path (sandboxes.ts resolves raw → pool → template), so a bare
  // {"template":"pt-base"} create inherited the stale 256M and 400'd against
  // the rebuilt template's 512M minimum (hit live 2026-06-10). Generic
  // templates need no hardcoded pool — dynamic prefix pools + stateful
  // capture cover warm paths.
  // Kortix Suna warm pool — pre-snapshot a fully-booted /kortix/health=200 VM,
  // claim a clone in ~1-2 s. The host-agent's patchSnapshotConfig rewrites the
  // CH serial backend to /dev/null on every clone so the guest's tty queue
  // never blocks (without this, Bun's main thread freezes in iterate_tty_write
  // and TCP accepts but never serves — see main.go patchSnapshotConfig).
  // With that fix in place, the snapshotted Bun resumes a working event loop
  // immediately on restore and serves /kortix/health within a second of claim.
  // 16 GB rootfs because the 4 GB pool VMs were ENOSPCing once an in-VM repo
  // clone + npm install + opencode SQLite session piled on. Pool snapshotName
  // bumps with the size so a stale 4 GB warm-kortix-8g snapshot on disk doesn't
  // get reused at the new spec (warm pool tries to mount it as a 16 GB device,
  // CH refuses — verified by lambda restart loop before the rename).
  // size: kortix warm spares are full Suna VMs (~2 real cores idle, 8 GiB) and
  // can only land on the lone haswell-fr-par host (cross-family), so a size of 6
  // consumed every core on a 12-core box and starved real resumes/active
  // sandboxes (host pegged >90%, nothing left to bring a stopped kortix back).
  // Keep a small buffer that leaves headroom; raise only as haswell host count grows.
  { template: "kortix-computer", cpu: 4, ramMb: 8192, diskGb: 16,
    snapshotName: "warm-kortix-16g",
    envVars:   { KORTIX_ENABLE_INNER_DOCKER: "0", PUID: "911", PGID: "911", TZ: "UTC" },
    readyHttp: { port: 8000, path: "/kortix/health", timeoutSec: 180 } },
];

// Dynamically-pooled template FAMILIES — no hardcoded content-addressed hash.
// Each maintain tick resolves the ready templates of each `prefix` that are
// ACTUALLY IN USE (a sandbox spawned from them within DYNAMIC_RECENCY_HOURS)
// and pools each; the resolved configs are cached so the sync spawn path
// (snapshotConfigForTemplate) matches them. We track USE (last_used_at), NOT
// created_at, because comp boots the gen its daemon-source content-hashes to —
// which diverges from "newest by date" when the source reverts to an older
// fingerprint (git reset / branch switch) or build-churn leaves newer UNUSED
// gens around. Newest-by-date then baked the wrong gen and comp's gen
// cold-booted forever (caught live 2026-06-13: 25s spawns). Use-driven
// resolution is self-correcting AND multi-env-safe: every gen any environment
// actually spawns from gets baked; gens nothing spawns from never do.
const DYNAMIC_RECENCY_HOURS = 6;   // a gen spawned-from within this window stays warm-baked
const DYNAMIC_REAP_HOURS = 48;     // abandoned gens (0 live, unused this long) get deprecated
const DYNAMIC_MAX_WARM = 5;        // bound concurrent warm gens per prefix (multi-env headroom)
type DynamicSnapshot = Omit<SnapshotConfig, "template" | "snapshotName"> & { prefix: string };
const DYNAMIC_SNAPSHOTS: DynamicSnapshot[] = [
  // (2026-06-15) kortix-default- dynamic warm-pool RETIRED. Kortix now ships ONE
  // capture='stateful' template (comp builds it WARM — KORTIX_WARM_POOL=1
  // scaffold-warms opencode + pins a root session, capture gated on the pin file
  // — and prunes the predecessor, so exactly one). That single stateful-<id>
  // snapshot is the only warm artifact, restore_clone-forked on demand: NO warm
  // pool, NO per-gen warm-<name> multi-snapshots. Keeping this entry made
  // dynamicResolved (warm-<name>) shadow the warm stateful-<id> in the spawn
  // path, so every fork cold-booted opencode (~6s wall). Stateful owns kortix warm.
];
const dynamicResolved = new Map<string, SnapshotConfig>(); // template name → resolved cfg

// True if `name` belongs to a dynamic pool family (kortix-default-*). Lets the
// spawn path tell "this is a poolable gen that SHOULD be warm" from "ordinary
// template" — so a cold-boot of a poolable gen can be logged loudly instead of
// failing silently (divergence canary).
export function isDynamicPoolTemplate(name: string): boolean {
  return DYNAMIC_SNAPSHOTS.some((d) => name.startsWith(d.prefix));
}

/** Tests: the dynamic families to resolve (none ship today), so a test can drive the dynamic map. */
export function __setDynamicFamiliesForTests(families: DynamicSnapshot[]): void {
  DYNAMIC_SNAPSHOTS.splice(0, DYNAMIC_SNAPSHOTS.length, ...families);
}

/** Replaces `target`'s entries with `next`'s with no await in between, so a create reading the map
 *  (snapshotConfigForTemplate) sees the previous set or the new one, never an empty map. */
function swapIn(target: Map<string, SnapshotConfig>, next: Map<string, SnapshotConfig>): void {
  target.clear();
  for (const [k, v] of next) target.set(k, v);
}

/** The dynamic families' configs as the database has them now. Read-only. */
async function readDynamicSnapshots(): Promise<Map<string, SnapshotConfig>> {
  // Rebuilt from scratch each tick: ALL ready gens per prefix that were
  // spawned-from within the recency window (keyed by template name, not prefix —
  // multiple gens can be warm at once for multi-env). A gen nothing has spawned
  // from (last_used_at NULL, e.g. a startup pre-build never booted) is NOT baked
  // until its first real spawn bumps last_used_at — that first spawn is the
  // accepted one-time cold boot; everything after it is warm.
  const next = new Map<string, SnapshotConfig>();
  for (const d of DYNAMIC_SNAPSHOTS) {
    const rows = await db.execute(sql`
      SELECT name FROM ${templates}
       WHERE name LIKE ${d.prefix + "%"} AND state = 'ready'
         AND last_used_at > now() - (${DYNAMIC_RECENCY_HOURS} || ' hours')::interval
       ORDER BY last_used_at DESC
       LIMIT ${DYNAMIC_MAX_WARM}`);
    const { prefix, ...rest } = d;
    for (const r of rows as any[]) {
      const name = r.name as string;
      next.set(name, { ...rest, template: name, snapshotName: `warm-${name}` });
    }
  }
  return next;
}

/** Resolves the dynamic families into dynamicResolved. The map was cleared BEFORE the per-family
 *  queries, so every create that read it while one was in flight (every 2 s tick) found no config
 *  and cold-booted; it is now built aside and swapped in once complete. */
export async function refreshDynamicSnapshots(): Promise<void> {
  swapIn(dynamicResolved, await readDynamicSnapshots());
}

// Deprecate dynamic-pool gens that are abandoned — zero live sandboxes and
// unused past the reap grace — and drop their warm snapshots fleet-wide. Bounds
// disk + bake-thrash from build-churn and retires superseded runtime
// generations after an upgrade. The grace (48h) is generous so any gen an env
// touched within two days survives even if it's outside the 6h warm window.
// HARD SAFETY: never reap a gen that's in the just-resolved warm set — the
// exclusion is EXPLICIT (not implied by the 48h>6h window relationship) so it
// holds even if an operator retunes the windows. SELECT-then-UPDATE per victim
// so the dropped snapshot name is captured BEFORE the name is mangled, and the
// per-tick victim count + host-command fan-out are bounded. Best-effort; never
// throws into the maintain loop.
async function reapAbandonedDynamicGens(): Promise<void> {
  const warm = new Set(dynamicResolved.keys());   // currently-warm gens are off-limits
  let readyHosts: any[] | null = null;
  for (const d of DYNAMIC_SNAPSHOTS) {
    const rows = await db.execute(sql`
      SELECT t.id, t.name FROM ${templates} t
       WHERE t.name LIKE ${d.prefix + "%"} AND t.state = 'ready'
         AND COALESCE(t.last_used_at, t.created_at) < now() - (${DYNAMIC_REAP_HOURS} || ' hours')::interval
         AND NOT EXISTS (
           SELECT 1 FROM ${sandboxes} s
            WHERE s.template_id = t.id AND s.deleted_at IS NULL
              AND s.state NOT IN ('deleted','failed-start')
         )
       LIMIT 10`) as any[];                        // bound per-tick blast radius
    const victims = rows.filter((r) => !warm.has(r.name as string));
    if (!victims.length) continue;
    if (!readyHosts) readyHosts = (await db.execute(sql`
      SELECT id FROM ${hosts}
       WHERE state = 'ready' AND COALESCE(metadata->>'cordoned', '') <> 'true'
       AND ${regionScope(sql`region`)}`)) as any[];
    for (const v of victims) {
      const snapName = `warm-${v.name}`;            // captured BEFORE mangle
      await db.execute(sql`UPDATE ${templates} SET state = 'deprecated', name = name || '__reaped' WHERE id = ${v.id}`);
      for (const h of readyHosts) {
        await enqueueHostCommand({
          hostId: h.id, sandboxId: null,
          op: 'template.drop_snapshot', payload: { name: snapName },
        }).catch(() => {});
      }
      console.log(`[seed-baker] reaped abandoned dynamic gen ${v.name} (dropped ${snapName} on ${readyHosts.length} host(s))`);
    }
  }
}

function effectiveSnapshotConfigs(): SnapshotConfig[] {
  // statefulResolved rides the same maintain loop: their snapshot gets built
  // on EVERY ready host (size=0 → the refill/provision steps no-op), so a
  // capture='stateful' spawn lands via=restore regardless of which host the
  // scheduler picks. Without this only the host the admin capture ran on had
  // the snapshot — measured live as 3/6 spawns silently falling back to
  // cold-boot (14-18s instead of ~2s).
  return [...SNAPSHOT_CONFIGS, ...dynamicResolved.values(), ...statefulResolved.values(), ...burstResolved.values()];
}

// ── Stateful-capture templates (experimental, opt-in) ─────────────────────
// A template with capture='stateful' is a size-0 on-demand-restore pool: its
// warm snapshot is built (boot → captureCondition → template.snapshot) and
// spawns restore_clone it. Resolved here so snapshotConfigForTemplate + the spawn
// path treat it like any other snapshot template. Separate map from the
// production pools so a bug here can't disturb the kortix warm pool.
const statefulResolved = new Map<string, SnapshotConfig>(); // template ID → cfg (NOT name — see SnapshotConfig.templateId)
// Burst captures (burstSnapshotConfigs), by snapshot name: baked on every host like the stateful ones.
const burstResolved = new Map<string, SnapshotConfig>();

// ── Burst captures (limits.org_overrides[org].sandboxBurstVcpus) ──────────
// An org with burst vCPUs N gets its sandbox restored from a capture of the same template taken at N vCPUs,
// so its guest has N vCPUs while its row, placement, pool and bill keep the cpu it asked for. A capture's
// vCPU count is fixed in its image (the guest kernel was booted with them), so the burst is a second image
// of the template, `stateful-<id>-vcpu<N>`, beside the plain one: nothing is hot-plugged on the create path,
// and every other org's restores of the template are untouched.
//
// Which templates: each stateful template the org owns, and its default template (orgDefaultTemplate, a
// global one included). A create from any other template restores its plain capture. Bounded: at most one
// extra capture per such template and N, and only while some org holds the grant; once none does, the
// capture leaves the keep-list (desiredSnapshotNames) and the host's evictor reclaims it.

// Burst RAM (limits.org_overrides[org].sandboxBurstRamMb, M MiB) is the same mechanism for memory: a capture's
// RAM is fixed in its image too, so a granted org's lone create of the template's size restores the template's
// capture taken at M MiB (and at N vCPUs when it also has burst vCPUs: one image holds both, `-vcpu<N>-ram<M>`,
// or `-ram<M>` alone). Unlike vCPUs, RAM is not overcommitted: that create is placed and admitted at M (sandboxes.ts).
// The burst is that restore and nothing else: a create placed on a host without the capture, any other cold boot,
// and a disk copy of a burst sandbox keep the RAM they asked for (a cold boot's kernel initialises all of its RAM).
// Each capture records its own wake-up list on its first warm restore per host (host-agent template_hot.go): a
// guest of M has another memory layout than the template's own capture, so the plain capture's list is no use to it.
// With sandboxBurstRamDefaultTemplateOnly (config.ts), the RAM half covers the org's default template alone: its own
// other templates (its inline image templates among them) get their burst vCPUs only, `-vcpu<N>`, and their creates
// keep the RAM they asked for (burstRamMbForCreate).

/** Is `t` the org's default template: what its defaultTemplate (orgDefaultTemplate) names, as a create naming no
 *  template looks it up (templateLookup.ts: its name in any case, or its id), a global template or the org's own
 *  (another org's same-named template never)? None without a defaultTemplate. */
export function isOrgDefaultTemplate(orgId: string | null | undefined, defaultTemplate: string | null, t: { id?: string | null; name?: string | null; orgId?: string | null }): boolean {
  if (!orgId || defaultTemplate == null || !(t.orgId == null || t.orgId === orgId)) return false;
  return (typeof t.name === 'string' && t.name.toLowerCase() === defaultTemplate.toLowerCase()) || (t.id != null && t.id === defaultTemplate);
}

/** The snapshot name of `snapshotName`'s capture at `vcpus` vCPUs and `ramMb` MiB (each 0: the template's own). */
export function burstSnapshotName(snapshotName: string, vcpus: number, ramMb = 0): string {
  return `${snapshotName}${vcpus > 0 ? `-vcpu${vcpus}` : ''}${ramMb > 0 ? `-ram${ramMb}` : ''}`;
}

/** Is `name` one of the burst captures of the capture `snapshotName` (burstSnapshotName: `-vcpu<N>`,
 *  `-vcpu<N>-ram<M>` or `-ram<M>` after it)? The host agent drops the same ones with it (cpu_burst.go
 *  burstCaptureNames). */
export function isBurstCaptureOf(name: string, snapshotName: string): boolean {
  return name.startsWith(`${snapshotName}-`) && /^(vcpu[0-9]+(-ram[0-9]+)?|ram[0-9]+)$/.test(name.slice(snapshotName.length + 1));
}

/** The burst captures `orgs` (config.ts sandboxBurstOrgs) need of the stateful templates `rows`, by name:
 *  one per template and grant, for a template below whose size the grant is (its vCPUs, its RAM or both). Pure. */
export function burstSnapshotConfigs(
  rows: Array<{ id: string; name: string; orgId?: string | null; defaultCpu: number; defaultRamMb?: number | null }>,
  orgs: Array<{ orgId: string; vcpus: number; ramMb?: number; defaultTemplate: string | null; ramDefaultOnly?: boolean }>,
  cfgOf: (row: any) => SnapshotConfig,
): Map<string, SnapshotConfig> {
  const out = new Map<string, SnapshotConfig>();
  for (const o of orgs) {
    for (const t of rows) {
      const owned = t.orgId === o.orgId;
      // Its default template by name: a global one, or its own (another org's same-named template never).
      const byDefault = isOrgDefaultTemplate(o.orgId, o.defaultTemplate, t);
      // Never a platform browser template (a default template named like one): a create of it reads only the
      // browser grant (burstVcpusForTemplate), so nobody would restore the capture this grant baked.
      if (!(owned || byDefault) || isPlatformBrowserTemplate(t)) continue;
      const base = cfgOf(t);
      const vcpus = o.vcpus > t.defaultCpu ? o.vcpus : 0;
      // The template's own RAM, from its row (the keep-list's cfgOf names only the snapshot).
      const tplRam = Number(t.defaultRamMb ?? base.ramMb);
      // Burst RAM only for its default template when the org's grant says so (sandboxBurstRamDefaultTemplateOnly):
      // a create of any other template keeps its RAM, so a capture at the grant's RAM would never be restored.
      const ramMb = Number.isFinite(tplRam) && (o.ramMb ?? 0) > tplRam && (!o.ramDefaultOnly || byDefault) ? o.ramMb! : 0;
      if (!vcpus && !ramMb) continue;
      const name = burstSnapshotName(base.snapshotName, vcpus, ramMb);
      if (!out.has(name)) out.set(name, { ...base, snapshotName: name, ...(vcpus ? { vcpus } : {}), ...(ramMb ? { burstRamMb: ramMb } : {}) });
      // An org with both grants also gets the capture at its vCPUs alone: a create whose burst RAM does not land
      // (its host lacks the capture at M, api/sandboxes.ts BURST RAM) restores this one at its ask, with its vCPUs.
      const vcpuOnly = vcpus && ramMb ? burstSnapshotName(base.snapshotName, vcpus) : null;
      if (vcpuOnly && !out.has(vcpuOnly)) out.set(vcpuOnly, { ...base, snapshotName: vcpuOnly, vcpus });
    }
  }
  return out;
}

// ── Browser burst captures (limits.org_overrides[org].browserBurstVcpus) ────
// The same mechanism for an org's browsers, under its own grant: a browser is a restore of a platform browser
// template's capture (global, 2 vCPU, 2 GiB), so the burst is that template's capture taken at N vCPUs, baked
// like the plain one (keepPageCache, the proxy prestart and densify follow the template's name: keepsPageCache),
// so a burst restore keeps every restored-browser path the plain one has (service.ts restorable, answer-early).
// Which templates: the current recipes' (CURRENT_BROWSER_TEMPLATES), headless and headful, at the org's browser
// size (config.ts browserVcpuFor); a previous recipe, a live image or another size restores its plain capture.
// A platform browser template never takes sandboxBurstVcpus (burstVcpusForTemplate): another org's browser grant
// bakes the capture, and an org with only the sandbox grant must not restore it.

/** The burst captures `orgs` (config.ts browserBurstOrgs) need of the current platform browser templates among the
 *  stateful templates `rows`, by name: one per template and N, for a template above whose size N is. Pure. */
export function browserBurstSnapshotConfigs(
  rows: Array<{ id: string; name: string; orgId?: string | null; defaultCpu: number }>,
  orgs: Array<{ orgId: string; vcpus: number; browserVcpu: BrowserVcpu }>,
  cfgOf: (row: any) => SnapshotConfig,
): Map<string, SnapshotConfig> {
  const out = new Map<string, SnapshotConfig>();
  for (const o of orgs) {
    const names = new Set((Object.keys(BROWSER_KINDS) as Array<keyof typeof BROWSER_KINDS>).map((k) => browserSpec(k, o.browserVcpu).template));
    for (const t of rows) {
      if (t.orgId || !names.has(t.name) || !(o.vcpus > t.defaultCpu)) continue;
      const base = cfgOf(t);
      const name = burstSnapshotName(base.snapshotName, o.vcpus);
      if (!out.has(name)) out.set(name, { ...base, snapshotName: name, vcpus: o.vcpus });
    }
  }
  return out;
}

/** Every burst capture the grants want of `rows`: the sandbox grants' (burstSnapshotConfigs) and the browser
 *  grants' (browserBurstSnapshotConfigs); one capture per name, whichever grant wants it. */
export function allBurstSnapshotConfigs(
  rows: Array<{ id: string; name: string; orgId?: string | null; defaultCpu: number; defaultRamMb?: number | null }>,
  cfgOf: (row: any) => SnapshotConfig,
): Map<string, SnapshotConfig> {
  return new Map([...burstSnapshotConfigs(rows, sandboxBurstOrgs(), cfgOf), ...browserBurstSnapshotConfigs(rows, browserBurstOrgs(), cfgOf)]);
}

/** A platform browser template: global, named with a browser prefix (SRSO_BROWSER_PREFIXES: the kinds', the sizes'
 *  and the live images'). An org's template named like one is not. */
export function isPlatformBrowserTemplate(t: { name?: string | null; orgId?: string | null }): boolean {
  const name = t.name;
  return !t.orgId && typeof name === 'string' && SRSO_BROWSER_PREFIXES.some((p) => name.startsWith(p));
}

/** The burst vCPUs a create of `tpl` by `orgId` is granted: a platform browser template's from browserBurstVcpus,
 *  every other template's from sandboxBurstVcpus (config.ts); 0 = none. Never throws. */
export function burstVcpusForTemplate(orgId: string | null | undefined, tpl: { name?: string | null; orgId?: string | null } | null | undefined): number {
  return tpl && isPlatformBrowserTemplate(tpl) ? browserBurstVcpusFor(orgId) : sandboxBurstVcpusFor(orgId);
}

/** What a cold boot of `tpl` by `orgId` at `cpu` vCPUs asks the host for: a platform browser template's
 *  browserBurstVcpus, every other template's sandboxBurstVcpus (config.ts sandboxBurstColdPayload), as `cpuMax`
 *  when above cpu, for a microVM without GPUs (config.ts burstColdPayloadOf). Never throws. */
export function burstColdPayloadFor(
  orgId: string | null | undefined, tpl: { name?: string | null; orgId?: string | null } | null | undefined,
  cpu: number, gpus: number | null | undefined, runtime: string | null | undefined = 'microvm',
): { cpuMax?: number } {
  return tpl && isPlatformBrowserTemplate(tpl)
    ? burstColdPayloadOf(browserBurstVcpusFor(orgId), cpu, gpus, runtime)
    : sandboxBurstColdPayload(orgId, cpu, gpus, runtime);
}

/** A host whose agent runs burst VMs (host-agent cpu_burst.go advertises metadata.cpuBurstV): only such a
 *  host bakes a burst capture or is sent one. An older agent drops cpuMax and would run the capture's vCPUs in
 *  the quota of the cpu it was asked for. Register drops the key (api/hosts.ts), so a rollback loses it. */
export function hostCanBurst(metadata: unknown): boolean {
  const v = (metadata as { cpuBurstV?: unknown } | null | undefined)?.cpuBurstV;
  return typeof v === 'number' && v >= 1;
}

/** Does the host whose metadata this is hold the burst capture `name` and run burst VMs (hostCanBurst): what a
 *  create needs to restore it. Its heartbeat's capture list (metadata.snapshotTemplates). */
export function hostHasBurstCapture(metadata: unknown, name: string): boolean {
  const snaps = (metadata as { snapshotTemplates?: unknown } | null | undefined)?.snapshotTemplates;
  return hostCanBurst(metadata) && Array.isArray(snaps) && snaps.some((s: any) => s?.name === name);
}

/** A host whose agent boots a disk-only clone at the sandbox.clone command's ramMb (host-agent restoreVM, advertised
 *  as metadata.diskCloneRamV): a disk copy of a burst RAM sandbox is booked at its source's ask there (api/sandboxes.ts
 *  diskCopyRam). Register drops the key, so an agent rolled back below it loses it (hosts.ts). */
export function hostBootsDiskCopyAtRam(metadata: unknown): boolean {
  const v = (metadata as { diskCloneRamV?: unknown } | null | undefined)?.diskCloneRamV;
  return typeof v === 'number' && v >= 1;
}

/** Burst captures given up after BURST_GIVE_UP_STRIKES unmet captures, by name: when. A burst capture runs the
 *  template's own capture condition at more vCPUs; one that keeps failing is left out (its creates restore the
 *  plain capture) for BURST_GIVE_UP_MS instead of costing an N-vCPU builder on every host every few minutes. */
const burstGivenUp = new Map<string, number>();
const BURST_GIVE_UP_STRIKES = 3;
const BURST_GIVE_UP_MS = 6 * 3600_000;
/** The burst captures `all` holds that have not been given up. */
function burstNotGivenUp(all: Map<string, SnapshotConfig>, now = Date.now()): Map<string, SnapshotConfig> {
  for (const [name, at] of burstGivenUp) if (now - at > BURST_GIVE_UP_MS) burstGivenUp.delete(name);
  return new Map([...all].filter(([name]) => !burstGivenUp.has(name)));
}

/** The burst capture a create of `cpu` vCPUs by `orgId`'s burst N restores in place of `snapshotName`, or
 *  null when it does not burst (N not above cpu, or no grant). Only a stateful capture has one. With
 *  `burstRamMb` (the create's guest RAM under a burst RAM grant, burstRamMbForCreate; 0 = none), the capture
 *  taken at that RAM too: N only when above cpu. */
export function burstSnapshotFor(snapshotName: string, cpu: number, vcpus: number, burstRamMb = 0): string | null {
  const v = vcpus > cpu ? vcpus : 0;
  if (!snapshotName.startsWith('stateful-') || !(v || burstRamMb > 0)) return null;
  return burstSnapshotName(snapshotName, v, burstRamMb > 0 ? burstRamMb : 0);
}

/** The guest RAM a create of `ramMb` MiB from `tpl` by `orgId` may get under its burst RAM grant (config.ts
 *  sandboxBurstRamMbFor): the grant's M when above ramMb, for a microVM without GPUs, never for a platform browser
 *  template (a browser keeps its size), and only for the org's default template when its grant is scoped to it
 *  (sandboxBurstRamDefaultTemplateOnly, isOrgDefaultTemplate); 0 = no burst. The create gates it on a create storm
 *  itself, and gets it only by restoring the capture taken at M (api/sandboxes.ts BURST RAM). Never throws. */
export function burstRamMbForCreate(
  orgId: string | null | undefined, tpl: { id?: string | null; name?: string | null; orgId?: string | null } | null | undefined,
  ramMb: number, gpus: number | null | undefined, runtime: string | null | undefined = 'microvm',
): number {
  if (tpl && isPlatformBrowserTemplate(tpl)) return 0;
  const m = burstRamOf(sandboxBurstRamMbFor(orgId), ramMb, gpus, runtime);
  if (m > 0 && sandboxBurstRamDefaultTemplateOnly(orgId) && !(tpl && isOrgDefaultTemplate(orgId, orgDefaultTemplate(orgId), tpl))) return 0;
  return m;
}
// Consecutive aborted stateful captures per snapshot — 3 strikes marks the
// template failed so a doomed capture condition can't churn builders forever.
const captureAborts = new Map<string, number>();

/**
 * A capture waits at most this long for its ready check. The value is the
 * tenant's (derive, from-build and register take it unbounded), and the wait
 * holds one of the builder slots every tenant shares, so an hour-long or
 * year-long timeout parked a slot. Clamped, never refused: callers keep working.
 */
export const MAX_CAPTURE_TIMEOUT_S = 1800;
export function captureTimeoutSec(v: unknown): number {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) return 180;
  return Math.min(n, MAX_CAPTURE_TIMEOUT_S);
}

export function statefulCfgFor(tpl: { id: string; name: string; orgId?: string | null; defaultCpu: number; defaultRamMb: number; defaultDiskGb: number; captureCondition: any; captureEnv?: any }): SnapshotConfig {
  const cc = tpl.captureCondition ?? {};
  return {
    template: tpl.name,
    cpu: tpl.defaultCpu, ramMb: tpl.defaultRamMb, diskGb: tpl.defaultDiskGb,
    snapshotName: `stateful-${tpl.id}`,
    stateful: true,
    templateId: tpl.id,
    ownerOrgId: tpl.orgId ?? null,
    readyHttp: cc.http ? { port: cc.http.port, path: cc.http.path, timeoutSec: captureTimeoutSec(cc.http.timeoutSec ?? 180) } : undefined,
    readyCmd: cc.cmd,
    readyCmdTimeoutSec: cc.timeoutSec == null ? cc.timeoutSec : captureTimeoutSec(cc.timeoutSec),
    // Capture-time builder env: bakes per-project state (repo, tokens) into
    // the warm snapshot so forks start with it already present.
    envVars: (tpl.captureEnv ?? undefined) as Record<string, string> | undefined,
  };
}

// Warm files are a cache, not the template catalogue. Keep new/recent templates
// and anything still used by a sandbox; an idle template can cold-boot from S3.
// Both the baker and the host's keep-list must use this predicate, or eviction
// merely starts another bake on every host.
//
// The current global browser templates are always eligible, used or not (browsers/currentTemplates.ts):
// a region where nobody opened a headful browser for a week must still start the next from memory,
// not a cold boot (60 s on a host's first, 2026-12-03).
async function statefulWarmEligible() {
  const always = await warmBrowserTemplates();
  // A global live browser template (browsers/liveImage.ts) serves creates only while it is no older
  // than browsers.live_image_max_age_hours; past that its image is captured nowhere again, whatever
  // sandboxes it has: a paused browser resumes from its own memory image, not the template's. The age
  // goes in as seconds with a type: an untyped "1.5" cast to int failed this whole query, and with it
  // every stateful template's warm image.
  const liveSecs = Math.round(Math.max(1, cfgNumber(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS) || 24) * 3600);
  return sql`((
  COALESCE(${templates.lastUsedAt}, ${templates.createdAt}) >= NOW() - INTERVAL '7 days'
  OR EXISTS (SELECT 1 FROM sandboxes
              WHERE template_id = ${templates.id} AND ${SANDBOX_PINS_TEMPLATE})
  ${always.length ? sql`OR (${templates.orgId} IS NULL AND ${inArray(templates.name, always)})` : sql``}
) AND (${templates.orgId} IS NOT NULL OR ${templates.name} NOT LIKE 'live-browser-%'
      OR ${templates.createdAt} >= NOW() - make_interval(secs => ${liveSecs}::double precision)))`;
}

/** The stateful templates' configs (by template id) and the burst captures the grants want of them
 *  (by snapshot name), as the database has them now. Read-only. */
async function readStatefulTemplates(): Promise<{ stateful: Map<string, SnapshotConfig>; burst: Map<string, SnapshotConfig> }> {
  // The two-second maintain loop needs only the warm config. build_spec can
  // contain megabytes of source; selecting the whole catalogue dominated DB egress.
  const rows = await db.select({
    id: templates.id, name: templates.name, orgId: templates.orgId,
    defaultCpu: templates.defaultCpu, defaultRamMb: templates.defaultRamMb,
    defaultDiskGb: templates.defaultDiskGb, captureCondition: templates.captureCondition,
    captureEnv: templates.captureEnv,
  }).from(templates)
    .where(and(eq(templates.capture, 'stateful'), eq(templates.state, 'ready'), await statefulWarmEligible()));
  return {
    stateful: new Map(rows.map((t) => [t.id, statefulCfgFor(t)])),
    burst: burstNotGivenUp(allBurstSnapshotConfigs(rows, statefulCfgFor)),
  };
}

export async function refreshStatefulTemplates(): Promise<void> {
  const { stateful, burst } = await readStatefulTemplates();
  const wanted = new Set([...[...stateful.values()].map((c) => c.snapshotName), ...burst.keys()]);
  // An idle snapshot can be evicted while this process stays up. If its
  // template becomes active again, rediscover/rebuild from host inventory.
  // The baker's own cache: the follower pass (resolveSnapshotsAsFollower) never prunes it.
  for (const key of snapshotsBuiltPerHost.keys()) {
    const name = key.slice(key.indexOf('|') + 1);
    if (name.startsWith('stateful-') && !wanted.has(name)) snapshotsBuiltPerHost.delete(key);
  }
  swapIn(statefulResolved, stateful);
  swapIn(burstResolved, burst);
}

// invalidateStatefulSnapshot — a capture='stateful' template was REBUILT, so
// its warm snapshot (reflinked OLD rootfs + OLD memory image) is stale on
// every host that holds it. Drop it fleet-wide (template.drop_snapshot →
// host removes the snapshot dir; the heartbeat's snapshotTemplates scan stops
// reporting it, so spawns cold-boot the NEW rootfs until the re-capture
// lands), clear the maintain loop's built-cache so it rebuilds, and kick a
// fresh capture immediately.
export async function invalidateStatefulSnapshot(tplId: string): Promise<void> {
  const [tpl] = await db.select().from(templates).where(eq(templates.id, tplId)).limit(1);
  if (!tpl || tpl.capture !== 'stateful') return;
  const snapshotName = `stateful-${tplId}`;
  // A rebuilt template's burst captures get a fresh chance (burstGivenUp).
  for (const name of [...burstGivenUp.keys()]) if (isBurstCaptureOf(name, snapshotName)) burstGivenUp.delete(name);
  const readyHosts = await db.execute(sql`
    SELECT id, COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps FROM ${hosts}
     WHERE state = 'ready' AND COALESCE(metadata->>'cordoned', '') <> 'true'
       AND ${regionScope(sql`region`)}`);
  for (const h of readyHosts as any[]) {
    // Its burst captures (burstSnapshotName) hold the same stale image: every one the host reports, and
    // every one this process wants (a bake that finished after the host's last report).
    const names = new Set([snapshotName, ...staleBurstNames(snapshotName, h.snaps)]);
    for (const n of burstResolved.keys()) if (isBurstCaptureOf(n, snapshotName)) names.add(n);
    for (const name of names) {
      snapshotsBuiltPerHost.delete(`${h.id}|${name}`);
      lastBuildFailure.delete(`${h.id}|${name}`);
      buildFailCount.delete(`${h.id}|${name}`);
      await enqueueHostCommand({
        hostId: h.id, sandboxId: null,
        op: 'template.drop_snapshot',
        payload: { name },
      });
    }
  }
  console.log(`[stateful] ${tplId} rebuilt — dropped stale snapshot '${snapshotName}' on ${(readyHosts as any[]).length} host(s), re-capturing`);
  void captureStatefulTemplate(tplId).catch((e: any) =>
    console.warn(`[stateful] re-capture after rebuild ${tplId}: ${e?.message ?? e}`));
}

/** The snapshot names a drop of the template capture `snapshotName` on a host names (a template delete, purge or org
 *  erasure): it, and every burst capture of it the host's snapshotTemplates report (staleBurstNames). An agent from
 *  before burst RAM drops only the `-vcpu<N>` captures with their template (cpu_burst.go burstCaptureNames); named
 *  here, the `-ram<M>` and `-vcpu<N>-ram<M>` ones go too, on any agent. */
export function snapshotDropNames(snapshotName: string, snaps: unknown): string[] {
  return [snapshotName, ...staleBurstNames(snapshotName, snaps)];
}

/** The burst captures of `snapshotName` a host's snapshotTemplates report names. */
export function staleBurstNames(snapshotName: string, snaps: unknown): string[] {
  if (!Array.isArray(snaps)) return [];
  return snaps.map((s: any) => (typeof s === 'string' ? s : s?.name))
    .filter((n: unknown): n is string => typeof n === 'string' && isBurstCaptureOf(n, snapshotName));
}

// ── A manual re-capture re-bakes the template's burst captures on its host ──
// POST /internal/admin/templates/:id/capture (admin.ts) captures `stateful-<id>` again on one host, and only that
// image. Its burst captures there (`-vcpu<N>`, `-ram<M>`, `-vcpu<N>-ram<M>`) are separate images, each from its own
// builder, so they kept whatever their own capture had: Prod us-node1 2026-12-17, the base captured again at 22:17
// (loading kvm before the capture, #4636), its burst captures still from 12-16 23:54 and 12-17 03:55, and every lone
// create of a granted org restored one of those. So after the base lands, its burst captures on that host are
// dropped (dropBurstCapturesOn), and the region leader's maintain loop bakes them again from the current code
// (forgetUnlistedBurst: the drop may run on another control plane than the one that bakes). Until one is back, a
// create on that host restores what it would without it, the plain capture at its ask (hostHasBurstCapture). Only
// a template image rebuild dropped them before (invalidateStatefulSnapshot, every host).

/** The reason a burst capture's drop after a manual re-capture carries (host_commands payload.reason). */
export const BURST_RECAPTURE_DROP_REASON = 'recapture';
/** dropBurstCapturesOn's waits, the page-cache drop's (PAGE_CACHE_DROP_GAP_MS, PAGE_CACHE_DROP_MAX_WAIT_MS): out of
 *  the host's inventory, then at least gapMs (a create that read it just before has its restore enqueued by then) and
 *  at most maxWaitMs for that host's restores of them to finish. */
const burstDropWaits = { gapMs: 5_000, maxWaitMs: 120_000, pollMs: 1_000 };
export function __setBurstDropWaitsForTests(w: Partial<typeof burstDropWaits>): void { Object.assign(burstDropWaits, w); }

/** Drops the burst captures of the template capture `snapshotName` on `hostId` (a manual re-capture landed there):
 *  every one the host reports (staleBurstNames) and every one this process wants (burstResolved). Each is taken
 *  out of the host's inventory first, so no create picks it while its restores finish, then dropped there
 *  (template.drop_snapshot) and forgotten as built. Returns the names dropped. */
export async function dropBurstCapturesOn(hostId: string, snapshotName: string): Promise<string[]> {
  const [row] = await db.execute(sql`
    SELECT COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps, now() AS t0 FROM ${hosts} WHERE id = ${hostId} LIMIT 1`) as any[];
  const snaps = typeof row?.snaps === 'string' ? JSON.parse(row.snaps) : row?.snaps;
  const names = new Set(staleBurstNames(snapshotName, snaps));
  for (const n of burstResolved.keys()) if (isBurstCaptureOf(n, snapshotName)) names.add(n);
  let list = [...names];
  if (!list.length) return [];
  const started = Date.now();
  const unlist = () => db.execute(sql`
    UPDATE ${hosts}
       SET metadata = jsonb_set(metadata, '{snapshotTemplates}', COALESCE((
             SELECT jsonb_agg(s) FROM jsonb_array_elements(metadata->'snapshotTemplates') s
              WHERE NOT (COALESCE(s->>'name', '') IN (${sql.join(list.map((n) => sql`${n}`), sql`, `)}))), '[]'::jsonb))
     WHERE id = ${hostId} AND jsonb_typeof(metadata->'snapshotTemplates') = 'array'`);
  await unlist();
  if (burstDropWaits.gapMs > 0) await Bun.sleep(burstDropWaits.gapMs);
  const pending = async () => { for (const n of list) if (await restorePendingOn(hostId, n)) return true; return false; };
  // A beat lists them again while the host still has them: out again on every look.
  while (Date.now() - started < burstDropWaits.maxWaitMs && await pending()) {
    await unlist();
    await Bun.sleep(burstDropWaits.pollMs);
  }
  // One the leader baked again meanwhile (its capture began after this drop did: a leader that did not hold it as
  // built) is the current code's already: kept, not dropped under it.
  const fresh = new Set((await db.execute(sql`
    SELECT DISTINCT payload->>'templateName' AS name FROM ${hostCommands}
     WHERE host_id = ${hostId} AND op = 'template.snapshot' AND created_at >= ${row?.t0 ?? new Date()}
       AND payload->>'templateName' IN (${sql.join(list.map((n) => sql`${n}`), sql`, `)})`) as any[]).map((r) => r.name as string));
  list = list.filter((n) => !fresh.has(n));
  if (!list.length) return [];
  await unlist();
  for (const name of list) {
    await enqueueHostCommand({ hostId, sandboxId: null, op: 'template.drop_snapshot', payload: { name, reason: BURST_RECAPTURE_DROP_REASON } });
  }
  // After the drops are queued: a bake this process starts now lands after them.
  for (const name of list) forgetBuilt(`${hostId}|${name}`);
  console.log(`[seed-baker] ${snapshotName}@${hostId} captured again — dropped its burst captures ${list.join(', ')}; the maintain loop bakes them again`);
  return list;
}

// Trigger a warm-capture for a capture='stateful' template (boot → condition →
// template.snapshot) on a host. Idempotent per host; cold-boot fallback covers
// any failure on the spawn side. Used by the admin capture endpoint, which also
// asks for dropBurstCaptures (above); a rebuild's re-capture does not (its
// invalidateStatefulSnapshot dropped them on every host already).
export async function captureStatefulTemplate(tplId: string, targetHostId?: string, opts: { dropBurstCaptures?: boolean } = {}): Promise<boolean> {
  const [tpl] = await db.select().from(templates)
    .where(and(eq(templates.id, tplId), eq(templates.state, 'ready'))).limit(1);
  if (!tpl || tpl.capture !== 'stateful') return false;
  const cfg = statefulCfgFor(tpl as any);
  statefulResolved.set(tpl.id, cfg); // make spawn-side resolution immediate (keyed by id)
  // The maintain loop's owner bounds (bakeOwner) hold here too: a rebuild's
  // re-capture (invalidateStatefulSnapshot) is the tenant's doing and runs on
  // whichever CP took the completion. The maintain loop bakes what is refused
  // here once the owner may have a builder.
  const owner = cfg.ownerOrgId ? await bakeOwner(cfg.ownerOrgId) : null;
  if (owner && bakeHeld(cfg, owner)) return false;
  const releaseOrg = takeOrgBuilder(cfg.ownerOrgId, owner?.internal ?? false);
  if (!releaseOrg) {
    console.log(`[seed-baker] ${cfg.snapshotName}: owner ${cfg.ownerOrgId} already has its builder — capture left to the maintain loop`);
    return false;
  }
  const built: { hostId?: string } = {};
  let ok: boolean;
  try {
    ok = await buildSnapshotTemplate(cfg, targetHostId, built);
  } finally { releaseOrg(); }
  if (ok && opts.dropBurstCaptures && built.hostId) {
    await dropBurstCapturesOn(built.hostId, cfg.snapshotName)
      .catch((e: any) => console.warn(`[seed-baker] ${cfg.snapshotName}@${built.hostId}: dropping its burst captures after the capture: ${e?.message ?? e}`));
  }
  return ok;
}

// Resolve the warm-snapshot config for a spawn. Static + dynamic pools resolve
// by template NAME (they are not per-org and carry no per-tenant state). The
// stateful map resolves by template ID ONLY — passing the id is what keeps a
// spawn off another org's same-named snapshot: templates.name is per-org unique
// (templates_org_name_live_idx), ids are global and unforgeable. A caller that has
// no id (older call site, a by-name probe) gets static/dynamic only, never a
// by-name stateful guess. A static/dynamic pool snapshot is baked from a GLOBAL
// template only (bakeSourceWhere), so a spawn whose template an org owns
// (orgId given and not null) never restores one: an org's own template that
// happens to share a pool's name boots its own image.
export function snapshotConfigForTemplate(name: string, id?: string, orgId?: string | null): SnapshotConfig | undefined {
  const pooled = orgId == null
    ? SNAPSHOT_CONFIGS.find(c => c.template === name) ?? [...dynamicResolved.values()].find(c => c.template === name)
    : undefined;
  return pooled ?? (id !== undefined ? statefulResolved.get(id) : undefined);
}

// desiredSnapshotNames — the authoritative set of snapshot-template dir names
// the fleet wants ALIVE right now: every static/dynamic pool config PLUS each
// active/recent stateful template's stateful-<id> snapshot. Used by the
// heartbeat as the keep-list for the host-agent's snapshot-template evictor —
// anything on a host NOT in this set (and stale) is orphaned dead weight
// (retired warm-pool leftovers, deprecated stateful captures) and safe to reap.
//
// The stateful half is queried from the DB directly (not the in-memory
// statefulResolved map) so a freshly-restarted CP whose maintain loop hasn't
// ticked yet still reports the true live set — otherwise the host would see an
// empty keep-list and, since the evictor is fail-closed on empty, simply skip
// (never wrongly evicts, but this keeps the signal accurate immediately).
export async function desiredSnapshotNames(): Promise<string[]> {
  const names = new Set<string>();
  for (const c of SNAPSHOT_CONFIGS) names.add(c.snapshotName);
  for (const c of dynamicResolved.values()) names.add(c.snapshotName);
  const rows = await db.select({ id: templates.id, name: templates.name, orgId: templates.orgId, defaultCpu: templates.defaultCpu, defaultRamMb: templates.defaultRamMb })
    .from(templates)
    .where(and(eq(templates.capture, 'stateful'), eq(templates.state, 'ready'), await statefulWarmEligible()));
  for (const r of rows) names.add(`stateful-${r.id}`);
  // The burst captures the grants want now, the sandbox grants' and the browser grants' (allBurstSnapshotConfigs);
  // one no grant wants is evicted.
  for (const n of allBurstSnapshotConfigs(rows, (t) => ({ snapshotName: `stateful-${t.id}` }) as SnapshotConfig).keys()) names.add(n);
  return [...names];
}

let started = false;

// Per-host cache of which snapshot templates exist on each host's disk. Snapshot
// templates are NOT replicated across hosts (no shared storage today), so a
// freshly-onboarded host has none of them — restore_clone there 500s with
// "snapshot-template missing" until we build one for that host.
// Key: `${hostId}|${snapshotName}`. Reset on CP restart (next maintain cycle
// re-checks; the per-host buildSnapshotTemplate is idempotent on the host-agent
// side — the host writes meta.json + memory-ranges atomically, and an existing
// dir is overwritten if re-built).
const snapshotsBuiltPerHost = new Map<string, boolean>();

// In-flight builder IDs the current CP process is actively managing. Lives
// for the duration of buildSnapshotTemplate (add at start, delete in finally).
// reconcileSnapshotBuilderRows reads this and skips IDs that are in here so
// the brief gap between a build's two cmds (create done → snapshot enqueue)
// doesn't get reaped as orphan. If the CP dies the set evaporates with the
// process and the next CP's reconciler can safely sweep what remained.
//
// The set only covers builds THIS process drives, and a capture can start on
// any CP process (admin request, host heartbeat) while the reaper runs on the
// region leader. So a live build also stamps metadata.builderAliveAt on its
// row every BUILDER_HEARTBEAT_MS; the reaper leaves a row with a recent stamp
// alone, and a build whose process died stops stamping and is swept as before.
const BUILDER_HEARTBEAT_MS = 30_000;
function stampBuilderAlive(builderId: string): Promise<unknown> {
  return db.execute(sql`
    UPDATE ${sandboxes}
       SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{builderAliveAt}', to_jsonb(now()), true)
     WHERE id = ${builderId} AND deleted_at IS NULL`)
    .catch((e: any) => console.warn(`[seed-baker] builder ${builderId} heartbeat failed: ${e?.message ?? e}`));
}
export const inflightBuilders = new Set<string>();

// Global concurrent-builder semaphore. Builders clone through the client's
// git origin (locally: one cloudflared tunnel); too many at once and every
// capture crawls past its condition budget. 4 = measured sweet spot: host-
// parallel bakes for one seed (3 hosts) plus one more template in flight.
let builderSlots = 4;
const builderWaiters: (() => void)[] = [];
const acquireBuilderSlot = (): Promise<void> =>
  builderSlots > 0 ? (builderSlots--, Promise.resolve()) : new Promise((r) => builderWaiters.push(r));
const releaseBuilderSlot = (): void => {
  const next = builderWaiters.shift();
  if (next) next(); else builderSlots++;
};

// ── What a template's OWNER may get from the builders ────────────────────────
// A bake boots a builder VM under BUILDER_ORG_ID: outside its owner's billing,
// the reaper and its pool, at the template's size, running the tenant's image
// and capture command for up to MAX_CAPTURE_TIMEOUT_S per condition. Nothing
// asked about the owner, so an org with no credit got builders for free, and
// one org's stateful templates (derive allows 200) could hold all four shared
// builderSlots. Two bounds now, for org-owned templates only:
//   - credit: an org the credit gate refuses new compute (no credit, deleted,
//     suspended; creditGateBlockReason) gets no builder. The bake is deferred,
//     not failed: no backoff, no capture strike, and it runs once the org may
//     start compute again.
//   - MAX_ORG_BUILDERS builder at a time per org. The rest wait for a later
//     maintain tick, again with no failure counted.
// Global templates (no owner: the platform's, the kortix-computer pool among
// them) are never held, and internal orgs (bauth_organization
// metadata.internal, the flag the credit gate already exempts) have no builder
// cap. The answer is cached for OWNER_TTL_MS, so a held org with many templates
// costs one lookup per window, not one per template per host per tick.
const MAX_ORG_BUILDERS = 1;
const OWNER_TTL_MS = 30_000;
type BakeOwner = { hold: GateBlockReason | null; internal: boolean };
const bakeOwners = new Map<string, { at: number; owner: BakeOwner }>();
const heldLogged = new Map<string, string>();

async function bakeOwner(orgId: string): Promise<BakeOwner> {
  const hit = bakeOwners.get(orgId);
  if (hit && Date.now() - hit.at < OWNER_TTL_MS) return hit.owner;
  const [hold, rows] = await Promise.all([
    creditGateBlockReason(orgId),
    // A failed lookup reads as not internal: the cap applies, which only
    // serializes the org's bakes.
    db.execute(sql`
      SELECT COALESCE(metadata->>'internal', '') = 'true' AS internal
        FROM bauth_organization WHERE id = ${orgId} LIMIT 1`).catch(() => [] as any[]),
  ]);
  const owner: BakeOwner = { hold, internal: (rows as any[])[0]?.internal === true };
  bakeOwners.set(orgId, { at: Date.now(), owner });
  return owner;
}

/**
 * The builder size past the owner's plan, or null. A builder boots at the
 * template's default cpu and memory, which PATCH and the build routes take up
 * to 16 vCPU / 32 GiB whatever the plan (a create at that size is refused, so
 * the template is only usable smaller): a $0.01 org could bake 16 vCPU builders
 * off its bill. Internal orgs are not held. Disk is not compute and not checked.
 */
function builderOverPlan(cfg: SnapshotConfig, owner: BakeOwner): string | null {
  if (owner.internal || !cfg.ownerOrgId) return null;
  const lim = orgSpecLimits(cfg.ownerOrgId);
  if (cfg.cpu > lim.maxCpu) return `builder cpu ${cfg.cpu} over the plan's ${lim.maxCpu}`;
  if (cfg.ramMb > lim.maxRamMb) return `builder memory ${cfg.ramMb} MiB over the plan's ${lim.maxRamMb}`;
  return null;
}

/** True when `owner` may not have a builder now; says why once per template and reason. */
function bakeHeld(cfg: SnapshotConfig, owner: BakeOwner): boolean {
  const key = cfg.snapshotName;
  const why = owner.hold ? `owner may not start compute (${owner.hold})` : builderOverPlan(cfg, owner);
  if (!why) { heldLogged.delete(key); return false; }
  if (heldLogged.get(key) !== why) {
    heldLogged.set(key, why);
    console.log(`[seed-baker] ${cfg.snapshotName}: ${why} — not baked until that changes; its sandboxes boot cold`);
  }
  return true;
}

const orgBuilders = new Map<string, number>();
/** Take one of the owner's builders: a release function, or null while the org has its share. */
function takeOrgBuilder(orgId: string | null | undefined, internal: boolean): (() => void) | null {
  if (!orgId || internal) return () => {};
  const n = orgBuilders.get(orgId) ?? 0;
  if (n >= MAX_ORG_BUILDERS) return null;
  orgBuilders.set(orgId, n + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (orgBuilders.get(orgId) ?? 1) - 1;
    if (left > 0) orgBuilders.set(orgId, left); else orgBuilders.delete(orgId);
  };
}

export function __resetBakeOwnersForTests(): void { bakeOwners.clear(); heldLogged.clear(); }

// Per-(host,snapshotName) last-failure timestamp + consecutive-failure count.
// After each failed build, back off [10s, 30s, 2m, 5m] then 5m forever — fast
// retry on transient blips, slow retry on persistent breakage. Flat 5-min
// cooldown left the pool empty for too long after any first failure (verified
// during the May 21 pt-base virtio-fs rollback; pool stayed at 1/25 for
// the full 5-min window despite the underlying issue clearing in ~30 s).
const lastBuildFailure = new Map<string, number>();
const buildFailCount   = new Map<string, number>();
const BUILD_BACKOFFS_MS = [10_000, 30_000, 120_000, 300_000];

export async function ensurePoolOrg(): Promise<void> {
  // Warm-pool sandboxes have org_id = BUILDER_ORG_ID so the user-facing lists
  // never show them. The row needs to exist in bauth_organization (where the
  // sandboxes.org_id FK now points) for the INSERT to satisfy the constraint.
  // Slug is unused for this internal row but needs to be unique — derive from id.
  // bauth_organization is a global table (db/ownership.ts): the row is written
  // once, through dbGlobal, and reaches every regional copy by replication.
  await dbGlobal.execute(sql`
    INSERT INTO bauth_organization (id, name, slug)
    VALUES (${BUILDER_ORG_ID}, ${'(warm-pool internal)'}, ${'warm-pool-internal'})
    ON CONFLICT (id) DO NOTHING`);
}

// Poll an HTTP endpoint inside the guest until 2xx or timeout. Uses /exec to
// run `curl` in the VM rather than reaching in via the edge proxy, since pool
// builders aren't exposed externally and this keeps the path independent of
// the proxy's port-routing config.
async function waitForGuestHttp(sandboxId: string, port: number, path: string, timeoutMs: number): Promise<boolean> {
  const { execInvm } = await import("./invmAgent");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await execInvm(sandboxId, ["sh", "-c",
        `curl -sk -m 3 -o /dev/null -w '%{http_code}' http://localhost:${port}${path}`], 5000);
      const code = (r.stdout ?? "").trim();
      if (/^2\d\d$/.test(code)) return true;
    } catch { /* keep polling */ }
    await Bun.sleep(2000);
  }
  return false;
}

// Poll a shell command inside the guest until it exits 0 (or timeout). Runs via
// /exec; exit 0 == "ready to snapshot". Mirrors waitForGuestHttp for capture
// conditions expressed as a command (template.captureCondition.cmd).
async function waitForGuestCmd(sandboxId: string, cmd: string, timeoutMs: number): Promise<boolean> {
  const { execInvm } = await import("./invmAgent");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await execInvm(sandboxId, ["sh", "-c", cmd], 5000);
      if (r.exit_code === 0) return true;
    } catch { /* keep polling */ }
    await Bun.sleep(2000);
  }
  return false;
}

async function waitCommand(cmdId: string, timeoutMs: number): Promise<"done" | "failed" | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT status FROM ${hostCommands} WHERE id = ${cmdId} LIMIT 1`);
    const row = (r as any[])[0];
    if (row && (row.status === "done" || row.status === "failed")) return row.status;
    await Bun.sleep(50);
  }
  return "timeout";
}

async function waitState(sandboxId: string, target: "running" | "deleted", timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await db.execute(sql`SELECT state, deleted_at FROM ${sandboxes} WHERE id = ${sandboxId} LIMIT 1`);
    const row = (r as any[])[0];
    if (!row) return target === "deleted";
    if (target === "running" && row.state === "running") return true;
    if (target === "deleted" && (row.state === "deleted" || row.deleted_at)) return true;
    if (row.state === "failed-start") return false;
    await Bun.sleep(50);
  }
  return false;
}

// A browser template's builder starts Chromium once, so its files are in the
// guest page cache when the image is taken (browsers/image.ts CAPTURE_HOLD). The
// host's default prep drops that cache first (prep_snapshot, meant for KSM, which
// is off), so every browser restored from the image read Chromium again from its
// own reflinked disk, which no other clone shares in the host page cache: 1.5 s on
// a lone create's first Chromium start, and 6.8 s p50 to the first CDP answer
// with 10 creates on one host, the guests at 59% IO wait p50 and up to 80% (Dev,
// 2026-12-03). keepPageCache
// asks the host to sync only (host-agent prepTemplateGuest), so those pages stay
// in the image, which every clone faults from one file in the host page cache.
// A host-agent without the field ignores it and drops as before.
//
// Global templates only: the browser templates are global, and an org's template
// that is merely named like one keeps the default.
/** Every name prefix that marks a template as a browser's for its guest SRSO mode: the kinds' and sizes'
 *  (ALL_BROWSER_TEMPLATE_PREFIXES) and the live templates' (liveTemplate.ts LIVE_TEMPLATE_PREFIX). */
export const SRSO_BROWSER_PREFIXES: readonly string[] = [...ALL_BROWSER_TEMPLATE_PREFIXES, LIVE_TEMPLATE_PREFIX];

/**
 * Who decides a template capture's guest SRSO mode (hostCommandPolicy.ts withGuestSrso, EnqueueArgs.guestSrsoOwner):
 * the template's org (null: a platform template, which follows flags.guest_srso_microcode alone), and whether the
 * template is a browser's by any of `names`: its own, and every template it was derived from (captureLineage;
 * a live browser template is derived from the headless one). Any name with a browser prefix
 * (SRSO_BROWSER_PREFIXES), an org's template named like one included, makes it a browser's: captured with Safe
 * RET whatever its owner asks.
 */
export function guestSrsoOwnerFor(names: Array<string | null | undefined>, templateOrgId: string | null | undefined): { orgId: string | null; browser: boolean } {
  return {
    orgId: templateOrgId ?? null,
    browser: names.some((n) => typeof n === 'string' && SRSO_BROWSER_PREFIXES.some((p) => n.startsWith(p))),
  };
}

/** The names of the templates `tpl` was derived from (build_spec.derived_from, POST /v1/templates/:id/derive),
 *  nearest first, at most `max` hops. A read that fails ends the walk and is reported as a browser ancestor
 *  (`browser-lineage-unread`), so a capture whose lineage cannot be read never gets the microcode mode. */
export async function captureLineage(tpl: { buildSpec?: unknown }, read: (id: string) => Promise<{ name: string; buildSpec?: unknown } | undefined>, max = 5): Promise<string[]> {
  const out: string[] = [];
  let spec = tpl.buildSpec as { derived_from?: unknown } | null | undefined;
  for (let i = 0; i < max && typeof spec?.derived_from === 'string'; i++) {
    let parent: { name: string; buildSpec?: unknown } | undefined;
    try { parent = await read(spec.derived_from); } catch { return [...out, `${SRSO_BROWSER_PREFIXES[0]}lineage-unread`]; }
    // A parent that is gone is a lineage that cannot be read either.
    if (!parent) return [...out, `${SRSO_BROWSER_PREFIXES[0]}lineage-unread`];
    out.push(parent.name);
    spec = parent.buildSpec as { derived_from?: unknown } | null | undefined;
  }
  return out;
}

export function keepsPageCache(cfg: { template: string; ownerOrgId?: string | null }): boolean {
  return !cfg.ownerOrgId
    && ALL_BROWSER_TEMPLATE_PREFIXES.some((p) => cfg.template.startsWith(p));
}

// A template listed in templates.page_cache_warm (by id) keeps its page cache too, after its builder ran the
// listed command (warmPageCache below): a clone's first run of that runtime then reads its pages from the
// template's memory image, one file every clone shares in the host page cache, instead of its own reflinked
// rootfs. Prod us-east 2026-12-24, node22-us (cache dropped): a fresh clone's first `node -v` read ~22 MB in
// 188 major faults, 74-195 ms; the second took 5 ms; and a burst of 100 clones reads that 100 times from NVMe.
// The image does not grow: CH writes every page the guest touched either way (host-agent prepTemplateGuest).
// Only keepPageCache follows it; a browser template's other behaviour (keepsPageCache) is unchanged.
/** Does this capture keep a warmed page cache (templates.page_cache_warm)? */
export function warmsPageCache(cfg: { templateId?: string }): boolean {
  return templatePageCacheWarmCmd(cfg.templateId) !== null;
}

/** How long a builder's warm command may run before the capture goes ahead without it. */
export const PAGE_CACHE_WARM_TIMEOUT_MS = 60_000;

/**
 * Runs the template's warm command (templates.page_cache_warm) in its builder, best-effort: a command that
 * fails or times out is logged and the capture goes ahead (it keeps whatever the command did read). Returns
 * what happened, for the log and the tests; 'none' when the template is not listed.
 */
export async function warmPageCache(
  builderId: string,
  cfg: { snapshotName: string; templateId?: string },
  exec: (sandboxId: string, cmd: string[], timeoutMs: number) => Promise<{ exit_code?: number; stderr?: string }>,
): Promise<'none' | 'ok' | 'failed'> {
  const cmd = templatePageCacheWarmCmd(cfg.templateId);
  if (cmd === null) return 'none';
  const t0 = Date.now();
  try {
    const r = await exec(builderId, ['sh', '-c', cmd], PAGE_CACHE_WARM_TIMEOUT_MS);
    if (r.exit_code === 0) {
      console.log(`[seed-baker] ${cfg.snapshotName}: page cache warmed in ${Date.now() - t0} ms`);
      return 'ok';
    }
    console.warn(`[seed-baker] ${cfg.snapshotName}: warm command exited ${r.exit_code} (${(r.stderr ?? '').slice(0, 200)}); capturing anyway`);
  } catch (e: any) {
    console.warn(`[seed-baker] ${cfg.snapshotName}: warm command failed (${e?.message ?? e}); capturing anyway`);
  }
  return 'failed';
}

/**
 * The env a snapshot builder boots with: the template's capture env, and for a platform browser
 * template captured while flags.browser_proxy_prestart is on, PROXY_PRESTART_ENV (image.ts): its
 * CDP proxy starts before the capture hold and is parked in the image. A builder of any other
 * template boots with exactly the env it always had.
 */
export function templateSnapshotBuilderEnv(cfg: { template: string; ownerOrgId?: string | null; envVars?: Record<string, string> }): Record<string, string> {
  const env = { ...(cfg.envVars ?? {}) };
  if (keepsPageCache(cfg) && browserProxyPrestartEnabled()) env[PROXY_PRESTART_ENV] = '1';
  return env;
}

/**
 * The template.snapshot payload for a builder of this config. `keepPageCache`
 * (above) and `densify` are each sent only when on: `densify` when the
 * template's org, or for a platform template the platform, has templateDensify
 * (templateDensifyEnabled, host-agent densify.go), or when it is a platform
 * browser template and flags.browser_template_densify is on
 * (browserTemplateDensifyEnabled), like restore_clone's fastNet,
 * so every other capture's payload is byte-for-byte what it was. `compact`
 * (holes kept, never dense: host-agent compact-wanted) is sent only when
 * densify is not and templateCompactEnabled is on; densify wins, and an agent
 * older than compact ignores the field. `zeroHoles` (the memory image's
 * all-zero page runs become holes: host-agent template_zero_holes.go) is sent
 * only when templateZeroHolesEnabled is on, beside any of the others; an agent
 * older than it ignores the field.
 */
export function templateSnapshotPayload(
  cfg: { template: string; snapshotName: string; ownerOrgId?: string | null; templateId?: string },
  builderId: string,
): { sandboxId: string; templateName: string; keepPageCache?: true; densify?: true; compact?: true; zeroHoles?: true } {
  const densify = templateDensifyEnabled(cfg.ownerOrgId) || (keepsPageCache(cfg) && browserTemplateDensifyEnabled());
  return {
    sandboxId: builderId,
    templateName: cfg.snapshotName,
    ...(keepsPageCache(cfg) || warmsPageCache(cfg) ? { keepPageCache: true as const } : {}),
    ...(densify ? { densify: true as const } : {}),
    ...(!densify && templateCompactEnabled(cfg.ownerOrgId) ? { compact: true as const } : {}),
    ...(templateZeroHolesEnabled(cfg.ownerOrgId) ? { zeroHoles: true as const } : {}),
  };
}

// keepPageCache only works on a host agent that knows it. A control plane that
// ships first has its browser snapshots baked by old agents, cache dropped, and
// presence is by name, so nothing would re-bake them after the hosts roll. A host
// that advertises templatePageCacheV marks what it bakes with the cache kept
// (snapshotTemplates[].pageCacheKept), so a current browser snapshot it reports
// without the mark was baked before it rolled. pageCacheRebakeStep re-bakes it:
//
//  1. It takes the snapshot out of that host's inventory, so creates stop
//     restoring it there (they restore on another host, or cold-boot). ONE host
//     per snapshot at a time in the region: the others keep serving the image
//     they have until this host's re-bake lands.
//  2. On a later tick, at least PAGE_CACHE_DROP_GAP_MS on and once no restore of
//     it is pending or running on that host (or PAGE_CACHE_DROP_MAX_WAIT_MS has
//     passed), it sends template.drop_snapshot with reason 'page_cache'; the
//     maintain loop then bakes it. Until the re-baked (marked) image is reported,
//     every tick takes an unmarked entry of it out of the inventory again: the
//     host lists it until the drop, and a beat scanned before the drop after.
//     A restore that still races the drop fails on a missing snapshot file, and
//     that falls back to a cold boot (restoreColdFallback.ts). The host's report
//     of the marked image releases the snapshot for the next host, whether or
//     not this process saw the bake succeed.
//
// Only the current recipes' templates (image.ts BROWSER_KINDS): an earlier
// recipe's stays warm-eligible for a while (statefulWarmEligible) but is being
// replaced, and is not worth a bake. Once per snapshot per host: this process
// does it once, and a 'page_cache' drop already in host_commands (an earlier
// control plane) means the host dropped it: the loop bakes it once more, sends no
// second drop and never adopts an unmarked report of it (a beat that predates the
// drop). A host that never marks costs one bake per control-plane process.

/** One host's snapshot inventory as the maintain loop reads it from hosts.metadata. */
export type HostSnapshots = { names: Set<string>; kept: Set<string>; pageCacheV: number };

export function hostSnapshotsFrom(snaps: unknown, pageCacheV: unknown): HostSnapshots {
  const arr = (typeof snaps === 'string' ? JSON.parse(snaps) : snaps ?? []) as any[];
  const list = Array.isArray(arr) ? arr : [];
  const v = Number(pageCacheV ?? 0); // jsonb arrives as 1 or as its text "1"
  return {
    names: new Set(list.map((s) => s?.name).filter(Boolean)),
    kept: new Set(list.filter((s) => s?.pageCacheKept === true).map((s) => s.name)),
    pageCacheV: Number.isFinite(v) ? v : 0,
  };
}

/** The global templates the current browser recipes build, one per kind and size (image.ts browserSpec). */
const CURRENT_BROWSER_TEMPLATES: ReadonlySet<string> = new Set(
  (Object.keys(BROWSER_KINDS) as Array<keyof typeof BROWSER_KINDS>).flatMap((k) => BROWSER_VCPUS.map((v) => browserSpec(k, v).template)));

/** A current browser template's snapshot, or a templates.page_cache_warm one's, this host baked with the cache dropped,
 *  on a host that now keeps it. */
export function needsPageCacheRebake(cfg: { template: string; snapshotName: string; ownerOrgId?: string | null; templateId?: string }, inv?: HostSnapshots): boolean {
  return !!inv && inv.pageCacheV >= 1 && ((!cfg.ownerOrgId && CURRENT_BROWSER_TEMPLATES.has(cfg.template)) || warmsPageCache(cfg))
    && inv.names.has(cfg.snapshotName) && !inv.kept.has(cfg.snapshotName);
}

const PAGE_CACHE_DROP_REASON = 'page_cache';
/** Between taking a snapshot out of a host's inventory and dropping it there: a create
 *  that read the inventory just before has its restore command enqueued by then. */
export const PAGE_CACHE_DROP_GAP_MS = 5_000;
/** How long the drop waits for that host's restores of the snapshot to finish. */
export const PAGE_CACHE_DROP_MAX_WAIT_MS = 120_000;
/** host|snapshot whose re-bake this process started (the once-per-process bound). */
const pageCacheStarted = new Set<string>();
/** host|snapshot out of the inventory, its drop not sent yet: when it was taken out. */
const pageCacheRemovedAt = new Map<string, number>();
/** host|snapshot dropped (here, or by an earlier control plane) and not baked again yet. */
const pageCacheDropped = new Set<string>();
/** snapshot → the one host of this region re-baking it. */
const pageCacheHolder = new Map<string, string>();
/** host|snapshot held by another host's earlier-control-plane drop: not asked again before this time. */
const pageCacheBlockedUntil = new Map<string, number>();
export const PAGE_CACHE_BLOCKED_RECHECK_MS = 60_000;

/** What the maintain loop does with one host's copy of a snapshot this tick: 'skip' the
 *  host, 'bake' it (and never adopt its reported entry), or 'none' (no page-cache business). */
export type PageCacheStep = 'skip' | 'bake' | 'none';

export async function pageCacheRebakeStep(
  hostId: string,
  cfg: { template: string; snapshotName: string; ownerOrgId?: string | null; templateId?: string },
  inv: HostSnapshots | undefined,
  readyHostIds: readonly string[],
  now: number = Date.now(),
): Promise<PageCacheStep> {
  const name = cfg.snapshotName;
  const k = `${hostId}|${name}`;
  const removedAt = pageCacheRemovedAt.get(k);
  if (removedAt !== undefined) {
    // Out of the inventory on every tick of the wait: the host still has it, so its
    // next beat lists it again and creates would go on restoring it there.
    if (inv?.names.has(name) && !inv.kept.has(name)) await removeFromHostInventory(hostId, name, inv);
    if (now - removedAt < PAGE_CACHE_DROP_GAP_MS) return 'skip';
    if (now - removedAt < PAGE_CACHE_DROP_MAX_WAIT_MS && await restorePendingOn(hostId, name)) return 'skip';
    pageCacheRemovedAt.delete(k);
    await removeFromHostInventory(hostId, name, inv);
    // The host drops the capture's burst captures with it (host-agent burstCaptureNames): out of the inventory
    // too, so this pass never adopts them as built before the host's next report.
    for (const b of [...(inv?.names ?? [])]) if (isBurstCaptureOf(b, name)) await removeFromHostInventory(hostId, b, inv);
    await enqueueHostCommand({
      hostId, sandboxId: null,
      op: 'template.drop_snapshot',
      payload: { name, reason: PAGE_CACHE_DROP_REASON },
    });
    pageCacheDropped.add(k);
    // The host drops the capture's burst captures with it (host-agent burstCaptureNames): bake them again too.
    for (const b of burstResolved.keys()) if (isBurstCaptureOf(b, name)) snapshotsBuiltPerHost.delete(`${hostId}|${b}`);
    console.log(`[seed-baker] ${name}@${hostId}: baked with the page cache dropped — dropped, re-baking once`);
    return 'bake';
  }
  if (pageCacheDropped.has(k)) {
    if (!inv?.kept.has(name)) {
      // Dropped and not re-baked: an unmarked entry is a beat that predates the drop.
      if (inv?.names.has(name)) await removeFromHostInventory(hostId, name, inv);
      return 'bake';
    }
    // The host reports the re-baked image, whether or not this process saw that bake
    // succeed (a bake slower than its wait, or one an earlier leader ran): release the
    // snapshot for the next host.
    notePageCacheBaked(hostId, name);
    return 'none';
  }
  if (!needsPageCacheRebake(cfg, inv) || pageCacheStarted.has(k)) return 'none';
  const holder = pageCacheHolder.get(name);
  if (holder !== undefined && holder !== hostId && readyHostIds.includes(holder)) return 'none';
  // Held by another host's earlier-control-plane drop: look again at most once a minute.
  if ((pageCacheBlockedUntil.get(k) ?? 0) > now) return 'none';
  // Claimed before the first await, so two hosts of one tick (Promise.all) cannot both start.
  pageCacheHolder.set(name, hostId);
  pageCacheStarted.add(k);
  const drops = await db.execute(sql`
    SELECT c.host_id,
           EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(h.metadata->'snapshotTemplates', '[]'::jsonb)) s
                    WHERE s->>'name' = ${name} AND s->>'pageCacheKept' = 'true') AS rebaked
      FROM ${hostCommands} c JOIN ${hosts} h ON h.id = c.host_id
     WHERE c.op = 'template.drop_snapshot'
       AND c.payload->>'name' = ${name} AND c.payload->>'reason' = ${PAGE_CACHE_DROP_REASON}`) as any[];
  if (drops.some((d) => d.host_id === hostId)) {
    forgetBuilt(k);
    pageCacheDropped.add(k);
    return 'bake';
  }
  // An earlier control plane's re-bake of it on another host, not landed yet.
  if (drops.some((d) => d.host_id !== hostId && !d.rebaked && readyHostIds.includes(d.host_id))) {
    pageCacheHolder.delete(name);
    pageCacheStarted.delete(k);
    pageCacheBlockedUntil.set(k, now + PAGE_CACHE_BLOCKED_RECHECK_MS);
    return 'none';
  }
  await removeFromHostInventory(hostId, name, inv);
  forgetBuilt(k);
  pageCacheRemovedAt.set(k, now);
  console.log(`[seed-baker] ${name}@${hostId}: baked with the page cache dropped (before the host rolled) — out of the inventory, dropping it once its restores are done`);
  return 'skip';
}

/** A bake of this snapshot on this host succeeded: its page-cache re-bake, if any, is done. */
export function notePageCacheBaked(hostId: string, name: string): void {
  const k = `${hostId}|${name}`;
  pageCacheDropped.delete(k);
  pageCacheRemovedAt.delete(k);
  if (pageCacheHolder.get(name) === hostId) pageCacheHolder.delete(name);
}

function forgetBuilt(k: string): void {
  snapshotsBuiltPerHost.delete(k);
  lastBuildFailure.delete(k);
  buildFailCount.delete(k);
}

/** host|burst capture this process holds as built while the host's reports do not list it: the maintain tick (its
 *  host read) that first saw it unlisted. Kept only for the keys the last tick looked at (pruneUnlistedBurst). */
const burstUnlistedSince = new Map<string, number>();
/** How long a burst capture held as built may be missing from its host's reports before it is baked again. Far above
 *  the reports' own lag (a host scans and beats every 5 s, and a beat from before a bake can overwrite its presence
 *  update), and above dropBurstCapturesOn's longest wait, while the host still has the capture and lists it. */
export const BURST_UNLISTED_REBAKE_MS = 180_000;

/** The maintain loop's look at a burst capture `k` (host|name) on the tick that read the hosts at `now`: `listed` =
 *  that read lists it. One held as built here and unlisted on every tick for BURST_UNLISTED_REBAKE_MS is forgotten,
 *  so this tick bakes it again: the drop after a manual re-capture (dropBurstCapturesOn) runs on whichever control
 *  plane took the request, and only the region leader bakes. Returns whether it was forgotten. */
export function forgetUnlistedBurst(k: string, listed: boolean, now = Date.now()): boolean {
  if (listed || !snapshotsBuiltPerHost.get(k)) { burstUnlistedSince.delete(k); return false; }
  const since = burstUnlistedSince.get(k);
  if (since === undefined) { burstUnlistedSince.set(k, now); return false; }
  if (now - since < BURST_UNLISTED_REBAKE_MS) return false;
  burstUnlistedSince.delete(k);
  forgetBuilt(k);
  return true;
}
/** After a maintain tick: the unlisted clocks of the keys it did not look at (an owner held, a host no longer ready,
 *  a capture given up or no longer wanted) are dropped, so a later look starts a clock of its own. */
export function pruneUnlistedBurst(looked: ReadonlySet<string>): void {
  for (const k of [...burstUnlistedSince.keys()]) if (!looked.has(k)) burstUnlistedSince.delete(k);
}
export function __setBuiltForTests(k: string, built: boolean): void {
  if (built) snapshotsBuiltPerHost.set(k, true); else snapshotsBuiltPerHost.delete(k);
}
export function __isBuiltForTests(k: string): boolean { return !!snapshotsBuiltPerHost.get(k); }

async function restorePendingOn(hostId: string, name: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 FROM ${hostCommands}
     WHERE host_id = ${hostId} AND op = 'sandbox.restore_clone'
       AND status IN ('pending', 'in_progress') AND payload->>'templateName' = ${name}
       AND created_at > now() - interval '10 minutes'
     LIMIT 1`) as any[];
  return rows.length > 0;
}

/** Takes the host's unmarked entry of this snapshot out of its inventory. A marked one
 *  (the re-baked image, written in between) stays. */
async function removeFromHostInventory(hostId: string, name: string, inv?: HostSnapshots): Promise<void> {
  await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = jsonb_set(metadata, '{snapshotTemplates}', COALESCE((
             SELECT jsonb_agg(s) FROM jsonb_array_elements(metadata->'snapshotTemplates') s
              WHERE s->>'name' <> ${name} OR s->>'pageCacheKept' = 'true'), '[]'::jsonb))
     WHERE id = ${hostId} AND jsonb_typeof(metadata->'snapshotTemplates') = 'array'`);
  if (!inv?.kept.has(name)) inv?.names.delete(name);
}

// Build a snapshot template by cold-booting a builder VM on a SPECIFIC host,
// snapshotting it (lands at /var/platinum/data/snapshot-templates/<name>/ on that
// host), killing the builder. Returns true on success.
//
// Pinning to a target host is what makes multi-host warm-pool actually work
// — every host needs its own copy of the snapshot dir. The previous code
// only built once (on whichever host the scheduler picked) and other hosts
// were stuck 500'ing on restore_clone forever.
const notResidentLogged = new Set<string>();

async function buildSnapshotTemplate(cfg: SnapshotConfig, targetHostId?: string, built?: { hostId?: string }): Promise<boolean> {
  // Multiple templates can share a name across rebuilds. Without a state
  // filter the unindexed scan can return a `deprecated` row first → silent
  // skip of the whole snapshot build → warm pool stays empty forever.
  const [tpl] = await db.select().from(templates)
    .where(bakeSourceWhere(cfg))
    .orderBy(sql`created_at DESC`)
    .limit(1);
  if (!tpl) return false;
  // Bake only what is RESIDENT in this region. The catalogue is global
  // (db/ownership.ts), so a regional control plane sees every template ever
  // built; its hosts can only materialise the ones whose chunks are in this
  // region's bucket. On the first day of the us-east cluster the baker tried
  // 28 home-region templates in ten minutes, every boot failed at
  // materialise, and the boot-health guard cordoned the only host.
  const myRegion = publicRegionForDatacenter(PT_REGION);
  if (myRegion) {
    const res = await residencyFor(tpl as any, myRegion);
    if (!res.resident) {
      if (!notResidentLogged.has(tpl.id)) {
        notResidentLogged.add(tpl.id);
        console.log(`[seed-baker] ${cfg.snapshotName}: template ${tpl.id} is not resident in ${myRegion} (${res.state}) — not baking here`);
      }
      return false;
    }
  }
  // A warm snapshot is baked by cold-booting the template, so the baking host
  // must run the guest kernel the template was built with (guestKernel.ts); a
  // host on another kernel refuses here instead of relaunching a VM that never
  // reaches vsock-ready.
  // A burst capture's builder (SnapshotConfig.vcpus, burstRamMb) boots, is placed and is charged at its vCPUs
  // and RAM: it is a full VM of that size while it lives, and its capture is what every restore of it has.
  const builderCpu = cfg.vcpus ?? cfg.cpu;
  const builderRamMb = cfg.burstRamMb ?? cfg.ramMb;
  const placement = targetHostId
    ? await scheduleOnHost(targetHostId, {
        cpu: builderCpu, ramMb: builderRamMb, diskGb: cfg.diskGb, guestKernel: tpl.guestKernel,
        // A named host is still fenced by pool: maintainOnce already skips the
        // rest, and an admin capture naming a dedicated host is refused here.
        pools: bakePoolsFor(tpl.orgId),
      })
    : await schedule({ cpu: builderCpu, ramMb: builderRamMb, diskGb: cfg.diskGb, guestKernel: tpl.guestKernel });
  if (!placement) return false;

  // The templates this one was derived from, for its guest SRSO mode: a template derived from a browser
  // template (a live one, from the headless template) is a browser's (guestSrsoOwnerFor).
  // Decided once, here (EnqueueArgs.guestSrsoOwner.ask): the enqueue does not read the flag again, so a flag
  // that flips in between never captures a template whose lineage was not read. Off (the default), a capture
  // reads nothing more.
  const srsoAsk = guestSrsoMicrocodeEnabled(tpl.orgId);
  const lineage = srsoAsk ? await captureLineage(tpl, async (id) => {
    const [p] = await db.select({ name: templates.name, buildSpec: templates.buildSpec }).from(templates).where(eq(templates.id, id)).limit(1);
    return p;
  }) : [];

  const builderId = `sbx_${ulid()}`;
  inflightBuilders.add(builderId);
  let aliveBeat: ReturnType<typeof setInterval> | undefined;
  try {
  // INSERT row + enqueue cmd in one tx so the reconciler can never observe
  // a builder row without its driving sandbox.create cmd (the causal
  // reconcileSnapshotBuilderRows sweep would otherwise reap it instantly).
  await db.transaction(async (tx) => {
    await tx.insert(sandboxes).values({
      id: builderId,
      orgId: BUILDER_ORG_ID,
      templateId: tpl.id,
      hostId: placement.hostId,
      state: "provisioning",
      cpu: builderCpu, ramMb: builderRamMb, diskGb: cfg.diskGb,
      vsockCid: placement.vsockCid,
      metadata: { pool: true, snapshotBuilder: true, snapshotName: cfg.snapshotName },
    });
    await enqueueHostCommand({
      hostId: placement.hostId,
      sandboxId: builderId,
      op: "sandbox.create",
      payload: {
        sandboxId: builderId,
        cpu: builderCpu, ramMb: builderRamMb, diskGb: cfg.diskGb,
        vsockCid: placement.vsockCid,
        kernelPath: tpl.kernelPath,
        rootfsPath: tpl.rootfsPath,
        envVars: templateSnapshotBuilderEnv(cfg),
        // Chunked-template materialization. Mirror of the field set in
        // /v1/sandboxes (sandboxes.ts) — without these the host-agent's
        // CAS materializer is bypassed on the builder spawn. If the
        // target host doesn't already have the rootfs locally (which is
        // the common case the moment a third host joins the cluster),
        // startVM's pre-flight stat fails and we get a fast failed-start.
        // That's what blocked every warm-pool refill on waw-3 until the
        // template was manually copied over.
        templateId:     tpl.id,
        manifestS3Key:  tpl.manifestS3Key ?? undefined,
        totalSizeBytes: tpl.totalSizeBytes ?? undefined,
        // CH snapshot/restore can't replay the vhost-user virtio-fs handshake
        // across processes — a snapshot taken with --fs hangs on restore.
        // Builders boot without virtio-fs so restored clones come up clean.
        skipVirtiofs: true,
        // The template snapshot is every clone's VM config: no live-resize
        // headroom in it (host-agent live_resize.go refuses to capture one).
        liveResize: false,
      },
      // The capture's owner decides its guest's SRSO mode (hostCommandPolicy.ts withGuestSrso): the
      // template's org, or the global flag for a platform template; a browser template never.
      guestSrsoOwner: { ...guestSrsoOwnerFor([tpl.name, cfg.template, ...lineage], tpl.orgId), ask: srsoAsk },
    }, tx);
  });
  // POST-COMMIT WAKE: the enqueue above runs inside the transaction, so
  // enqueueHostCommand stays silent (row invisible until COMMIT). Signal here.
  wakeHost(placement.hostId);
  await stampBuilderAlive(builderId);
  aliveBeat = setInterval(() => { void stampBuilderAlive(builderId); }, BUILDER_HEARTBEAT_MS);
  aliveBeat.unref?.();
  console.log(`[seed-baker] building snapshot template '${cfg.snapshotName}' via builder ${builderId} on host=${placement.hostId}`);

  // Wait for the builder to reach 'running' OR 'failed-start' — whichever
  // comes first. waitState short-circuits on failed-start (no time-based
  // wait there), so a missing-rootfs / vsock-timeout / OOM dies fast and
  // the per-host backoff kicks in. The deadline below is the WORST case
  // (cold-boot 8 GiB kortix-computer with first-time CAS materialize from
  // S3 on a slow link) — under normal conditions waitState returns much
  // sooner. PT_WARM_BUILDER_DEADLINE_S lets the operator raise it for
  // exceptionally large templates without a redeploy.
  const builderDeadlineMs = Math.max(60, parseInt(process.env.PT_WARM_BUILDER_DEADLINE_S ?? '300')) * 1000;
  const tStart = Date.now();
  if (!await waitState(builderId, "running", builderDeadlineMs)) {
    const elapsed = Date.now() - tStart;
    // Pull the actual reason (failed-start with error_message vs hit
    // deadline) so the log line points the operator at the real problem
    // — was it "template rootfs missing", "in-VM agent didn't respond",
    // or genuinely "took >5 min and we gave up"?
    const r = await db.execute(sql`
      SELECT state, error_message FROM ${sandboxes} WHERE id = ${builderId} LIMIT 1`);
    const row = (r as any[])[0];
    const reason = row?.state === 'failed-start'
      ? `failed-start: ${row.error_message ?? '(no error_message)'}`
      : `deadline ${builderDeadlineMs/1000}s exceeded (state=${row?.state ?? 'unknown'})`;
    console.warn(`[seed-baker] builder ${builderId} on host=${placement.hostId} did not reach running after ${elapsed}ms — ${reason}`);
    const { recordHostEvent } = await import('./hostEvents');
    // ONE failed bake is not an incident. These builders are internal
    // (org_pool_warm_internal), nothing customer-facing depends on a given
    // attempt, and the bake retries on the next maintain tick — on a different
    // host, since the per-host backoff steers it away. Paging on each one is
    // how five alerts fired inside 60 seconds on 2026-08-05 when a single host
    // came back unproven: noise that buried the actual finding.
    //
    // What IS worth a human: the same snapshot failing over and over, because
    // then the seed never bakes and forks stay cold. So count recent failures
    // for THIS snapshot and escalate only once it is clearly not transient.
    // Same philosophy as cmd_failed_benign — 'warn' keeps it in the incident
    // timeline without paging.
    const prior = await db.execute(sql`
      SELECT count(*)::int AS n
        FROM host_events
       WHERE kind = 'warm_pool_fail'
         AND context->>'snapshotName' = ${cfg.snapshotName}
         AND ts > now() - interval '1 hour'`);
    const persistent = Number((prior as any[])[0]?.n ?? 0) >= 2;   // this one makes 3
    recordHostEvent({
      hostId: placement.hostId,
      sandboxId: builderId,
      kind: 'warm_pool_fail',
      severity: persistent ? 'error' : 'warn',
      message: persistent
        ? `warm-pool builder for ${cfg.snapshotName} failed repeatedly (3+ in 1h): ${reason}`
        : `warm-pool builder for ${cfg.snapshotName} failed: ${reason} (will retry)`,
      context: { snapshotName: cfg.snapshotName, elapsedMs: elapsed, deadlineMs: builderDeadlineMs, persistent },
    });
    // CRITICAL: if waitState returned false due to deadline (state still
    // 'provisioning'), the CH process is STILL ALIVE on the host eating
    // CPU. Just bailing out leaks the VM and the next maintenance tick
    // fires a fresh builder — within ~30 min a single saturated host
    // accumulates 4-8 stuck 100%-CPU CH processes (verified on waw-3
    // 2026-05-26). Enqueue sandbox.delete so host-agent kills the
    // process + frees the jaildir before we return. For 'failed-start'
    // rows the host-agent already cleaned up; the delete is a no-op
    // but harmless (idempotent at the host-agent's command processor).
    //
    // We AWAIT the delete completion — fire-and-forget left the next
    // maintain cycle racing the cleanup; if it lost, a fresh builder was
    // queued onto a host still holding the old CH process. 60 s is
    // comfortably above the host-agent's actual delete latency (~2 s on
    // hot hosts, ~10 s if jaildir teardown hits I/O contention). On
    // timeout we fall through anyway — the orphan reaper will mop up,
    // but the next maintain tick is paced by our backoff so the leak
    // stays bounded.
    try {
      const delCmd = await enqueueHostCommand({
        destroys: 'seedbaker-builder-cleanup',
        hostId: placement.hostId,
        sandboxId: builderId,
        op: 'sandbox.delete',
        payload: { sandboxId: builderId },
      });
      const delStatus = await waitCommand(delCmd, 60_000);
      if (delStatus !== 'done') {
        console.warn(`[seed-baker] cleanup-delete for ${builderId} did not finish (${delStatus}); orphan reaper will sweep`);
      }
    } catch (e: any) {
      console.warn(`[seed-baker] failed to enqueue cleanup-delete for ${builderId}: ${e?.message ?? e}`);
    }
    return false;
  }

  // Optional: wait for the image's user-facing health endpoint to flip 2xx
  // before snapshotting. Without this, clones from the snapshot resume in a
  // half-booted state and the user-visible runtime takes another 30+ s to
  // become ready — defeating the point of the warm pool for slow-booting
  // payloads like Kortix Suna.
  // For STATEFUL templates an unmet capture condition is fatal: the whole
  // point of the snapshot is "runtime fully ready", and every fork inherits
  // whatever state we freeze. Snapshotting a half-booted builder bakes a
  // permanently-broken seed (caught live 2026-06-10: a seed whose repo URL
  // had rotted captured 'anyway' and every fork came up without the repo).
  // Abort, clean up the builder, and let the next maintain tick retry.
  // Plain warm pools keep the old lenient behavior — a slow-but-booting
  // spare is still useful there.
  const abortCapture = async (what: string): Promise<false> => {
    console.warn(`[seed-baker] builder ${builderId} ${what} — stateful capture ABORTED (no snapshot)`);
    try {
      const delCmd = await enqueueHostCommand({
        destroys: 'seedbaker-builder-cleanup',
        hostId: placement.hostId, sandboxId: builderId,
        op: 'sandbox.delete', payload: { sandboxId: builderId },
      });
      await waitCommand(delCmd, 60_000);
    } catch (e: any) {
      console.warn(`[seed-baker] failed to clean up aborted builder ${builderId}: ${e?.message ?? e}`);
    }
    // A condition that can NEVER pass (e.g. the baked repo URL rotted) would
    // otherwise re-boot a doomed builder every maintain tick, forever. After three
    // consecutive aborts we give up the WARM capture — but the template's ROOTFS is
    // already built + chunked + state='ready' (the seed baker only captures
    // ready+stateful templates), so we must NOT mark it failed. Marking it failed
    // poisoned every session into a delete+inline-rebuild treadmill (incident
    // 2026-06-24: a swap-derived default's capture timed out → state='failed' →
    // 40s+ "Starting the agent"). Instead DROP the warm intent (capture='none'):
    // the template stays READY and serves a COLD-boot clone (no warm snapshot), and
    // capture='none' takes it out of the maintain query (line ~224) so we stop
    // re-booting the doomed builder. A real rebuild re-sets capture='stateful'.
    const aborts = (captureAborts.get(cfg.snapshotName) ?? 0) + 1;
    captureAborts.set(cfg.snapshotName, aborts);
    if (isBurstCapture(cfg)) {
      // A burst capture (burstSnapshotConfigs) that keeps failing is given up, never the template: its plain
      // capture serves the org's creates as before.
      if (aborts >= BURST_GIVE_UP_STRIKES) {
        burstGivenUp.set(cfg.snapshotName, Date.now());
        burstResolved.delete(cfg.snapshotName);
        captureAborts.delete(cfg.snapshotName);
        console.warn(`[seed-baker] burst capture ${cfg.snapshotName} given up for ${BURST_GIVE_UP_MS / 3600_000} h after ${aborts} unmet captures (${what}); its creates restore the plain capture`);
      }
      return false;
    }
    if (aborts >= 3 && cfg.snapshotName.startsWith('stateful-')) {
      const tplId = cfg.snapshotName.slice('stateful-'.length);
      await dbGlobal.update(templates)
        .set({ capture: 'none', buildLogs: `stateful capture unmet ${aborts}x (${what}) — serving COLD (no warm snapshot, NOT failed)` })
        .where(eq(templates.id, tplId))
        .catch((e: any) => console.warn(`[seed-baker] failed to drop capture for ${tplId}: ${e?.message ?? e}`));
      statefulResolved.delete(tplId); // keyed by id, not cfg.template (name)
      captureAborts.delete(cfg.snapshotName);
      console.warn(`[seed-baker] stateful template ${tplId} → capture='none' (cold fallback) after ${aborts} unmet captures — NOT failed (would have poisoned session-start)`);
    }
    return false;
  };
  if (cfg.readyHttp) {
    const ok = await waitForGuestHttp(builderId, cfg.readyHttp.port, cfg.readyHttp.path, cfg.readyHttp.timeoutSec * 1000);
    if (!ok) {
      if (cfg.stateful) return await abortCapture(`${cfg.readyHttp.path}:${cfg.readyHttp.port} never returned 2xx within ${cfg.readyHttp.timeoutSec}s`);
      console.warn(`[seed-baker] builder ${builderId} ${cfg.readyHttp.path}:${cfg.readyHttp.port} never returned 2xx within ${cfg.readyHttp.timeoutSec}s — snapshotting anyway`);
    }
  }
  // Capture condition expressed as a command (stateful templates): snapshot once
  // it exits 0. The command also doubles as a "warm marker" injector (it runs in
  // the builder, so any state it writes is captured in the snapshot).
  if (cfg.readyCmd) {
    const tmoSec = cfg.readyCmdTimeoutSec ?? 180;
    const ok = await waitForGuestCmd(builderId, cfg.readyCmd, tmoSec * 1000);
    if (!ok) {
      if (cfg.stateful) return await abortCapture(`capture cmd never exited 0 within ${tmoSec}s`);
      console.warn(`[seed-baker] builder ${builderId} capture cmd never exited 0 within ${tmoSec}s — snapshotting anyway`);
    }
  }

  // A template listed in templates.page_cache_warm: its runtime's pages go into the page cache the capture keeps.
  await warmPageCache(builderId, cfg, async (id, cmd, ms) => (await import("./invmAgent")).execInvm(id, cmd, ms));

  const snapCmd = await enqueueHostCommand({
    hostId: placement.hostId,
    sandboxId: builderId,
    op: "template.snapshot",
    payload: templateSnapshotPayload(cfg, builderId),
  });
  // Wide ceiling: an 8 GiB kortix template.snapshot clocks 70-90 s on prod
  // NVMe (memory dump dominates). The previous 30 s was guaranteed to time
  // out — the snapshot would eventually succeed on the host, but the CP
  // treated every build as failed, leaked the builder row, and the
  // failure-backoff in maintainOnce kept us from retrying for 5 min after
  // each "failure".
  const status = await waitCommand(snapCmd, 180000);
  if (status !== "done") {
    console.warn(`[seed-baker] template.snapshot failed: ${status}`);
    return false;
  }
  console.log(`[seed-baker] snapshot template '${cfg.snapshotName}' built`);
  captureAborts.delete(cfg.snapshotName);
  // Authoritative presence update. The heartbeat's snapshotTemplates scan
  // ships on a 30s cadence, so for up to 30s after a bake the spawn gate AND
  // the scheduler's snapshot-locality preference read STALE host metadata and
  // cold-boot right past a freshly built snapshot (caught live 2026-06-11:
  // snapshot built at :18, session at :26 cold-booted on the very host that
  // had it). We KNOW the build just completed on this host — record it now;
  // the periodic scan remains the reconciler for deletions/external changes.
  // With the page-cache mark the host's result reports (keptPageCache), as its
  // scan will: an entry recorded without it would read as a snapshot baked with
  // the cache dropped (pageCacheRebakeStep). Replaces an entry of the same name.
  // And with the SRSO mode its guest booted with (guestSrso, the host's result and its scan), which every
  // restore of it inherits.
  const [snapRes] = await db.execute(sql`SELECT result->>'keptPageCache' AS kept, result->>'guestSrso' AS srso FROM ${hostCommands} WHERE id = ${snapCmd} LIMIT 1`)
    .catch(() => []) as any[];
  const entry = {
    name: cfg.snapshotName,
    ...(snapRes?.kept === 'true' ? { pageCacheKept: true } : {}),
    ...(snapRes?.srso === 'microcode' ? { guestSrso: 'microcode' } : {}),
  };
  await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = jsonb_set(
             COALESCE(metadata, '{}'::jsonb), '{snapshotTemplates}',
             COALESCE((SELECT jsonb_agg(s) FROM jsonb_array_elements(COALESCE(metadata->'snapshotTemplates', '[]'::jsonb)) s
                        WHERE s->>'name' <> ${cfg.snapshotName}), '[]'::jsonb)
               || jsonb_build_array(${JSON.stringify(entry)}::jsonb),
             true)
     WHERE id = ${placement.hostId}
  `).catch((e: any) => console.warn(`[seed-baker] presence update for ${cfg.snapshotName}@${placement.hostId}: ${e?.message}`));
  if (built) built.hostId = placement.hostId;
  return true;
  } finally {
    if (aliveBeat) clearInterval(aliveBeat);
    inflightBuilders.delete(builderId);
  }
}

async function maintainOnce(): Promise<void> {
  // Discover ready hosts so we can ensure the snapshot template exists on
  // each one before refilling there — WITH each host's reported snapshot
  // inventory, so we can seed the in-memory built-cache from reality instead
  // of re-baking everything after every CP restart (each "re-bake" is a full
  // builder VM boot + condition wait + snapshot; a deploy used to trigger
  // hosts × templates of them, starving fresh seeds for many minutes).
  // A cordoned host is EXCLUDED here, exactly as the scheduler excludes it.
  //
  // The reconciler's slow-boot / disk cordon sets metadata.cordoned='true' and
  // deliberately leaves hosts.state = 'ready' — so a `state = 'ready'` filter
  // alone still selects a host the platform has already stopped sending work
  // to. Prod 2026-08-01: node-3 was cordoned at 14:55:47 (quoted verbatim; the
  // "can't boot guests" claim in it was retired on 2026-08-13 — see
  // cordonUnhealthyHosts)
  //
  //     slow_boot_cordon: 2 sandboxes stuck starting >90s — can't boot guests
  //
  // and the scheduler correctly stopped placing on it, but this loop kept
  // targeting it and re-failing every stateful seed — 12+ error events in 5
  // minutes (warm_pool_fail → failed_start → cmd_failed, on repeat) against a
  // host nothing else would touch. The cordon has to mean the same thing to
  // every producer of work, not just to customer placement.
  const readyHosts = await db.execute(sql`
    SELECT id, pool, COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps,
           metadata->'templatePageCacheV' AS page_cache_v, metadata->'cpuBurstV' AS cpu_burst_v
      FROM ${hosts}
     WHERE state = 'ready'
       AND COALESCE(metadata->>'cordoned', '') <> 'true'
       AND ${regionScope(sql`region`)}
       AND extract(epoch from now() - last_heartbeat) < 60
  `);
  const hostIds: string[] = (readyHosts as any[]).map(r => r.id);
  if (!hostIds.length) return;
  // The burst captures this tick looks at, and when it read the hosts (forgetUnlistedBurst, pruneUnlistedBurst).
  const tickAt = Date.now();
  const burstLooked = new Set<string>();
  const hostSnaps = new Map<string, Set<string>>();
  const poolOfHost = (readyHosts as any[]).map((r) => ({ id: r.id as string, pool: (r.pool ?? null) as string | null }));
  const burstHosts = new Set((readyHosts as any[]).filter((r) => hostCanBurst({ cpuBurstV: r.cpu_burst_v })).map((r) => r.id as string));
  const hostInv = new Map<string, HostSnapshots>();
  for (const r of readyHosts as any[]) {
    const inv = hostSnapshotsFrom(r.snaps, r.page_cache_v);
    hostInv.set(r.id, inv);
    hostSnaps.set(r.id, inv.names);
  }

  // Resolve dynamic (prefix-based) pools to their current ready template before
  // we build/refill. Failure here just leaves them unpooled this tick.
  await refreshDynamicSnapshots().catch((e: any) => console.warn(`[seed-baker] refreshDynamicSnapshots: ${e?.message}`));
  // Resolve capture='stateful' templates so the spawn path can restore_clone
  // them. Isolated in its own try — a failure here must never block the
  // production pool refill below.
  await refreshStatefulTemplates().catch((e: any) => console.warn(`[seed-baker] refreshStatefulTemplates: ${e?.message}`));
  // Retire abandoned dynamic gens (bounds disk + bake-thrash). After the
  // refresh so we never reap a gen that's in the just-resolved warm set.
  await reapAbandonedDynamicGens().catch((e: any) => console.warn(`[seed-baker] reapAbandonedDynamicGens: ${e?.message}`));

  const maintainCfg = async (cfg: SnapshotConfig): Promise<void> => {
    try {
      // An owner the credit gate refuses gets no builder: deferred, not failed.
      const owner = cfg.ownerOrgId ? await bakeOwner(cfg.ownerOrgId) : null;
      if (owner && bakeHeld(cfg, owner)) return;
      // Only the hosts in a pool this template's owner can be placed in; a burst capture only on a host whose
      // agent runs burst VMs (hostCanBurst).
      const cfgHostIds = (await bakeHostIdsFor(cfg, poolOfHost)).filter((h) => !isBurstCapture(cfg) || burstHosts.has(h));
      // Build the snapshot template on EVERY ready host the first time we
      // see it. Without this, only the first host that ran a builder has
      // the snapshot, and provisionPoolVM scheduling onto a different host
      // 500s on restore_clone for that host's lifetime.
      // All hosts bake in PARALLEL. Serial host order made a fresh seed's
      // usable-window = sum of per-host bakes (observed 31s + 19s); the
      // scheduler's snapshot-locality preference routes forks to whichever
      // host finishes FIRST, so the window is now one bake, not N. The
      // global builderSlots semaphore bounds total concurrent builders so a
      // multi-template burst can't saturate the git proxy again (the 6-
      // concurrent-clones crawl of 2026-06-11).
      await Promise.all(cfgHostIds.map(async (hostId) => {
        const k = `${hostId}|${cfg.snapshotName}`;
        // A current browser snapshot baked with its page cache dropped: taken out
        // of service on one host at a time, dropped there, baked again
        // (pageCacheRebakeStep). 'bake' never adopts the host's report of it.
        const pageCache = await pageCacheRebakeStep(hostId, cfg, hostInv.get(hostId), hostIds);
        if (pageCache === 'skip') return;
        // A burst capture held as built that its host has stopped listing (dropped after a manual re-capture,
        // dropBurstCapturesOn, possibly by another control plane): baked again (forgetUnlistedBurst).
        if (isBurstCapture(cfg)) {
          burstLooked.add(k);
          if (forgetUnlistedBurst(k, !!hostSnaps.get(hostId)?.has(cfg.snapshotName), tickAt)) {
            console.log(`[seed-baker] ${cfg.snapshotName}@${hostId}: not on the host's list for ${BURST_UNLISTED_REBAKE_MS / 1000} s — baking it again`);
          }
        }
        // Trust the host's reported inventory: if it already carries this
        // snapshot (heartbeat scan or event-driven completion update), don't
        // re-bake it — adopt into the in-memory cache and move on.
        if (pageCache !== 'bake' && !snapshotsBuiltPerHost.get(k) && hostSnaps.get(hostId)?.has(cfg.snapshotName)) {
          snapshotsBuiltPerHost.set(k, true);
        }
        if (snapshotsBuiltPerHost.get(k)) return;
        // Exponential backoff after consecutive failures (see BUILD_BACKOFFS_MS).
        const lastFail = lastBuildFailure.get(k);
        const fails    = buildFailCount.get(k) ?? 0;
        const cooldown = BUILD_BACKOFFS_MS[Math.min(fails, BUILD_BACKOFFS_MS.length) - 1] ?? 0;
        if (lastFail && Date.now() - lastFail < cooldown) return;
        // One builder at a time per owner org (takeOrgBuilder). Taken before a
        // shared slot, so the org's other bakes skip this tick instead of
        // queueing in front of other orgs, and no failure is counted.
        const releaseOrg = takeOrgBuilder(cfg.ownerOrgId, owner?.internal ?? false);
        if (!releaseOrg) return;
        try {
          await acquireBuilderSlot();
          try {
            const ok = await buildSnapshotTemplate(cfg, hostId);
            if (ok) { snapshotsBuiltPerHost.set(k, true); buildFailCount.delete(k); lastBuildFailure.delete(k); notePageCacheBaked(hostId, cfg.snapshotName); }
            else    { lastBuildFailure.set(k, Date.now()); buildFailCount.set(k, fails + 1); }
          } finally { releaseBuilderSlot(); }
        } finally { releaseOrg(); }
      }));

      // Don't provision until EVERY ready host has the template built. Otherwise
      // schedule() can pick a host that hasn't built it yet and we burn 25
      // doomed restore_clone commands that sit in_progress for the reconciler's
      // 5-min visibility_timeout (verified on May 21: 25 zombie pool VMs from
      // exactly this race after draining + rebuilding warm-base-256).
      if (!cfgHostIds.every(h => snapshotsBuiltPerHost.get(`${h}|${cfg.snapshotName}`))) return;
      // NO POOLS: snapshots are FILES on disk; nothing idles. Spawns CoW-fork
      // them on demand via restore_clone (sandboxes.ts). The pool-VM refill/
      // claim machinery that used to live here was deleted 2026-06-11 —
      // hard product rule: zero pre-booted spares, ever.
    } catch (e: any) {
      console.warn(`[seed-baker] maintain ${cfg.template}/${cfg.ramMb}MB error: ${e.message}`);
    }
  };

  // Bounded parallelism ACROSS templates. The old serial sweep let one slow
  // or doomed capture head-of-line block every other template's snapshot
  // bake — observed live: a fresh project's seed waited >12 min behind a
  // rotted seed's 240s abort train plus a dead generation's rebake. Three
  // workers pull from a shared cursor; per-host order WITHIN one template
  // stays serial (one builder VM per host at a time, as before).
  // Fewest hosts baked first. An owner gets one builder at a time, taken by
  // whichever of its templates comes first. In catalogue order a new seed would
  // wait behind every host still missing an older one, while one baked host is
  // what makes a seed warm (forks go to the host that has it).
  const cfgs = effectiveSnapshotConfigs();
  const bakedOn = (c: SnapshotConfig) => hostIds.filter((h) =>
    snapshotsBuiltPerHost.get(`${h}|${c.snapshotName}`) || hostSnaps.get(h)?.has(c.snapshotName)).length;
  const baked = new Map(cfgs.map((c) => [c, bakedOn(c)]));
  // A burst capture (burstSnapshotConfigs) after every plain one: a plain capture is what makes a template
  // warm for everyone, a burst one only adds vCPUs or RAM to a granted org's creates.
  cfgs.sort((a, b) => (isBurstCapture(a) ? 1 : 0) - (isBurstCapture(b) ? 1 : 0) || baked.get(a)! - baked.get(b)!);
  let nextCfg = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, cfgs.length) }, async () => {
      while (nextCfg < cfgs.length) {
        const cfg = cfgs[nextCfg++]!;
        await maintainCfg(cfg);
      }
    }),
  );
  pruneUnlistedBurst(burstLooked);

  // Garbage-collect pool failed-start leftovers. Each warm-pool builder or
  // refill that fails leaves a row in 'failed-start' state with deleted_at
  // NULL — capacity was released on the transition, but the row sits in
  // the sandboxes table forever. Prod was seeing 2000+ such rows within
  // 2 days, all from the kortix-8g builder timing out on the old 30 s
  // ceiling. They carry no useful telemetry (no exec history, no user
  // payload) so a hard-delete past 1 hour is safe.
  //
  // Delete host_commands first — sandbox_id has no FK so a sandboxes
  // delete leaves ghost rows that the reconciler only sweeps on a 5 min
  // cycle. Doing both in order keeps the integrity-check (e2e flow 30)
  // green and matches the reconciler's "no orphan command" invariant.
  await db.execute(sql`
    DELETE FROM ${hostCommands}
     WHERE sandbox_id IN (
       SELECT id FROM ${sandboxes}
        WHERE org_id = ${BUILDER_ORG_ID}
          AND state = 'failed-start'
          AND created_at < NOW() - INTERVAL '1 hour'
     )
  `);
  await db.execute(sql`
    DELETE FROM ${sandboxes}
     WHERE org_id = ${BUILDER_ORG_ID}
       AND state = 'failed-start'
       AND created_at < NOW() - INTERVAL '1 hour'
  `);
}

// Snapshot-builder leak cleanup lives in reconciler.ts
// (reconcileSnapshotBuilderRows) — causal, no time threshold.

export function startSeedBaker(): void {
  if (started) return;
  started = true;
  // The baker writes the resolved maps from here on: a follower loop in this process stops now.
  stopSnapshotResolveFollower('leader');
  (async () => {
    await ensurePoolOrg();
    while (true) {
      try {
        await maintainOnce();
      } catch (e: any) {
        // A transient fault mid-cycle (e.g. a PlanetScale pooler CONNECTION_CLOSED
        // on one of the failed-start GC deletes) must NOT escape the loop — that
        // permanently stops ALL seed baking until the CP restarts. Log and carry
        // on to the next tick, exactly like the reconciler cycle.
        console.warn(`[seed-baker] maintain cycle err (continuing): ${e?.message ?? e}`);
      }
      await Bun.sleep(2000);
    }
  })().catch((e) => console.error(`[seed-baker] maintenance loop crashed (fatal, before loop): ${e}`));
}

// ── Followers resolve too (flags.snapshot_resolve_followers) ──────────────
// snapshotConfigForTemplate reads dynamicResolved, statefulResolved and burstResolved, and only
// maintainOnce filled them: the region leader's baker. Every other process that serves creates (a
// second control-plane node, the new colour of a blue-green swap until the old one lets the lease
// go, any process after a failover) held them empty, so each of its creates of a stateful or
// dynamic template found no config and cold-booted. Prod us-east 2026-12-25: 6/6 creates through
// the standby node cold-booted (301-528 ms) while 6/6 through the leader restored (184-315 ms).
//
// With the flag on, a process that does not bake runs the same two reads every
// FOLLOWER_RESOLVE_MS and swaps the three maps in. Reads only: it builds, reaps, drops and deletes
// nothing, and leaves the baker's per-host built cache (snapshotsBuiltPerHost) and failure counts
// alone. It stops for good once this process bakes (the region lease came here, startSeedBaker),
// and a pass that was in flight then is discarded, so the two never both write the maps.
export const FOLLOWER_RESOLVE_MS = 5_000;
const follower = {
  timer: null as ReturnType<typeof setInterval> | null,
  inflight: null as Promise<void> | null,
  stoppedBecause: null as null | 'leader' | 'shutdown',
  // The maps hold what a follower pass put there (dropped again when the flag goes off).
  holding: false,
  passes: 0,
  failures: 0,
  lastPassAt: null as number | null,
  lastError: null as string | null,
};

/** One follower pass: reads the dynamic families and the stateful templates, then swaps all three
 *  maps in at once, unless this process started baking meanwhile or `stillFollower()` says no.
 *  Returns whether it swapped. */
export async function resolveSnapshotsAsFollower(stillFollower: () => boolean = () => true): Promise<boolean> {
  const dynamic = await readDynamicSnapshots();
  const { stateful, burst } = await readStatefulTemplates();
  if (started || !stillFollower()) return false;
  swapIn(dynamicResolved, dynamic);
  swapIn(statefulResolved, stateful);
  swapIn(burstResolved, burst);
  return true;
}

/** Starts the follower loop in a process that may not hold the region lease (server.ts: every
 *  process). Each tick: nothing once this process bakes or leads (the loop stops for good); while
 *  flags.snapshot_resolve_followers is off, no query (and the configs a pass resolved are dropped once);
 *  nothing while a pass is still in flight; else one pass. A pass that fails is logged and the next
 *  tick tries again. */
export function startSnapshotResolveFollower(isLeader: () => boolean, everyMs = FOLLOWER_RESOLVE_MS): void {
  if (follower.timer || follower.stoppedBecause) return;
  const tick = () => {
    if (!follower.timer) return;
    if (started || isLeader()) { stopSnapshotResolveFollower('leader'); return; }
    if (follower.inflight) return;
    if (!cfgBool(K.SNAPSHOT_RESOLVE_FOLLOWERS)) {
      // Turned off: back to what a follower held before this loop (nothing; its creates cold-boot),
      // not configs that go stale from here on.
      if (follower.holding) {
        dynamicResolved.clear();
        statefulResolved.clear();
        burstResolved.clear();
        follower.holding = false;
        console.log('[seed-baker] flags.snapshot_resolve_followers off: the follower dropped the configs it resolved');
      }
      return;
    }
    follower.inflight = resolveSnapshotsAsFollower(() => !isLeader() && !follower.stoppedBecause && cfgBool(K.SNAPSHOT_RESOLVE_FOLLOWERS))
      .then((swapped) => {
        if (!swapped) return;
        follower.holding = true;
        follower.passes++;
        follower.lastPassAt = Date.now();
        follower.lastError = null;
      }, (e: any) => {
        follower.failures++;
        follower.lastError = String(e?.message ?? e).slice(0, 200);
        console.warn(`[seed-baker] follower resolve (continuing): ${follower.lastError}`);
      })
      .finally(() => { follower.inflight = null; });
  };
  follower.timer = setInterval(tick, everyMs);
  follower.timer.unref?.();
  tick();
}

/** Stops the follower loop for good (shutdown, or this process bakes now: startSeedBaker calls it).
 *  A pass in flight is discarded when it lands. */
export function stopSnapshotResolveFollower(why: 'leader' | 'shutdown' = 'shutdown'): void {
  const wasRunning = !!follower.timer;
  if (follower.timer) { clearInterval(follower.timer); follower.timer = null; }
  follower.stoppedBecause ??= why;
  if (wasRunning && why === 'leader') console.log('[seed-baker] this process bakes now: the follower resolve loop stops');
}

/** GET /internal/admin/snapshot-resolve: what this process resolves and whether its follower loop
 *  runs. Counts only: a stateful config carries the template's capture env. */
export function snapshotResolveStatus(isLeader: boolean) {
  return {
    leader: isLeader,
    baking: started,
    flag: cfgBool(K.SNAPSHOT_RESOLVE_FOLLOWERS),
    follower: {
      running: !!follower.timer,
      stoppedBecause: follower.stoppedBecause,
      passes: follower.passes,
      failures: follower.failures,
      lastPassAt: follower.lastPassAt == null ? null : new Date(follower.lastPassAt).toISOString(),
      lastError: follower.lastError,
    },
    resolved: {
      static: SNAPSHOT_CONFIGS.length,
      dynamic: dynamicResolved.size,
      stateful: statefulResolved.size,
      burst: burstResolved.size,
    },
  };
}

/** Tests: the follower loop as at boot, and no pass counted. */
export function __resetSnapshotResolveFollowerForTests(): void {
  if (follower.timer) clearInterval(follower.timer);
  Object.assign(follower, { timer: null, inflight: null, stoppedBecause: null, holding: false, passes: 0, failures: 0, lastPassAt: null, lastError: null });
}

/** Tests: empties the three maps, as in a process that never resolved. */
export function __clearResolvedForTests(): void {
  dynamicResolved.clear();
  statefulResolved.clear();
  burstResolved.clear();
}
