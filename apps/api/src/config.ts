// Runtime config + feature flags, DB-backed so operators can change pricing,
// overcommit thresholds, and flags WITHOUT a code deploy. Design invariants:
//
//   - Fail-safe: accessors NEVER throw and NEVER hit the DB on the hot path.
//     They read an in-memory cache; a missing/invalid/unreachable value falls
//     back to the registry default. So a DB hiccup can't change behavior.
//   - No behavior change at defaults: every default below equals today's
//     hardcoded/env value, so an empty app_config table == current behavior.
//   - No arbitrary keys: only keys in REGISTRY can be read or written, and
//     writes are bounds-checked. A stale/out-of-bounds DB row is ignored
//     (default used) and logged — never applied.
//   - Audited: writes go through the admin API, which records an audit_event.
//
// The cache refreshes every REFRESH_MS and immediately after a write, so a
// change propagates fleet-wide within REFRESH_MS.

import { db } from './db/client';
import { appConfig } from './db/schema';
import { eq } from 'drizzle-orm';
import { DEFAULT_REGIONS } from './regionsDefault';

type CfgType = 'number' | 'boolean' | 'string' | 'json';
interface CfgDef {
  type: CfgType;
  default: number | boolean | string | object;
  min?: number;
  max?: number;
  category: string;
  description: string;
}

// The ONLY settable keys. Defaults MUST equal the current hardcoded/env value.
export const REGISTRY: Record<string, CfgDef> = {
  // ── pricing (per-unit, micro-dollars) — read by billing.ts at emit time.
  // Changing these is NOT retroactive: rows already billed keep their price.
  // Defaults set to undercut the AI-sandbox market (competitors ≈ $0.05/vCPU-hr,
  // $0.0162/GiB-hr, $0.000108/GiB-hr) by ~15–30%, cheaper but sustainable.
  //   cpu 10 µ$/vCPU-s   = $0.036/vCPU-hr  (~28% under)
  //   ram 4 µ$/GiB-s     = $0.0144/GiB-hr  (~11% under)
  //   storage 90 µ$/GiB-h= $0.065/GiB-month (~17% under)
  'pricing.cpu_second_micros':       { type: 'number', default: 10, min: 0, max: 1e7, category: 'pricing', description: 'µ$ per vCPU-second' },
  'pricing.ram_gib_second_micros':   { type: 'number', default: 4,  min: 0, max: 1e6, category: 'pricing', description: 'µ$ per GiB-second' },
  'pricing.storage_gb_hour_micros':  { type: 'number', default: 90, min: 0, max: 1e7, category: 'pricing', description: 'µ$ per GB-hour' },
  // ── competitor benchmark + profitability model (admin Finance panel). These do
  // NOT change live billing — they drive the read-only pricing/margin view.
  // Reference rates seeded from a representative market competitor (2026):
  // $0.0504/vCPU-hr=14µ$/s, $0.0162/GiB-hr=4.5µ$/s, $0.000108/GiB-hr=108µ$/GB-h.
  // Modeled Platinum "target" price = competitor reference × factor.
  'pricing.competitor_reference':         { type: 'json',   default: { cpu_second_micros: 14, ram_gib_second_micros: 4.5, storage_gb_hour_micros: 108 }, category: 'pricing', description: 'Competitor reference rates in the same µ$ units — the benchmark the Finance panel prices against. Display/model only, never billed.' },
  'pricing.platinum_target_factor':       { type: 'number', default: 0.3333, min: 0, max: 2, category: 'pricing', description: 'Modeled Platinum price as a fraction of the competitor reference (0.3333 = ⅓). Drives the target column + margin in the Finance panel. Does NOT change live pricing.* rates.' },
  'pricing.infra_cost_per_host_hour_usd': { type: 'number', default: 1.0, min: 0, max: 1000, category: 'pricing', description: 'Fallback infra cost per host-hour (USD) for the profitability P&L when a host has no price_per_hour_cents set. Set real per-host cost via admin host pricing to override.' },
  // ── overcommit — read by scheduler.ts / status.ts. Default honors the
  // legacy PT_HOST_CPU_REFUSE_PCT env so existing deployments are unchanged.
  'overcommit.host_cpu_refuse_pct': { type: 'number', default: parseInt(process.env.PT_HOST_CPU_REFUSE_PCT ?? '85'), min: 1, max: 100, category: 'overcommit', description: 'Refuse new placement on a host whose measured cpu_used_pct exceeds this' },
  // CPU allocation overcommit: a host may allocate cpu_total × this many vCPUs.
  // 1.0 = strict 1:1 (legacy). Sandboxes are mostly idle (waiting on the agent/
  // user), so packing more is safe — the measured-cpu guard above is the
  // real-load backstop that stops placement the moment a host actually runs hot.
  // RAM and disk are never OVER-committed. They are in fact slightly UNDER-
  // committed for NEW placement (ram_alloc_ratio below, DISK_OVERCOMMIT_SAFE_FRAC
  // in scheduler.ts) to leave headroom; existing-host paths (start/resume/resize/
  // clone/fork) keep the strict raw ceiling.
  'overcommit.cpu_alloc_ratio': { type: 'number', default: 1.0, min: 1, max: 16, category: 'overcommit', description: 'CPU allocation overcommit ratio — host allocatable vCPUs = cpu_total × this. 1.0 = strict 1:1. The measured cpu_used_pct guard is the safety backstop.' },
  // RAM allocation RESERVE ratio (the mirror image of cpu_alloc_ratio: that one
  // scales capacity UP, this one scales it DOWN). Hosts advertise raw
  // /proc/meminfo MemTotal (host-agent hostCapacity), which sets aside nothing
  // for the kernel, host-agent, virtiofsd, Cloud Hypervisor RSS or guest page
  // tables, all of which pt-vms.slice charges but ram_allocated_mb never counts.
  // Applied to NEW placement only; do NOT add a second host-side discount, two
  // discounts multiply silently (0.8 × 0.8 = 0.64) with no single place showing
  // the effective number.
  'overcommit.ram_alloc_ratio': { type: 'number', default: 0.8, min: 0.5, max: 1.0, category: 'overcommit', description: 'RAM allocation reserve ratio: a host is only offered NEW sandboxes while ram_allocated_mb ≤ ram_total_mb × this. Reserves headroom for the kernel, host-agent, virtiofsd, CH RSS and page tables that pt-vms.slice charges but ram_allocated_mb does not count. 1.0 = no reserve (pre-fix behaviour).' },
  // Warm-pool spare multiplier. effective target spares = floor(cfg.size × this).
  // 0 = keep NO idle running spares (the snapshot template is still built on every
  // host, so spawns restore-clone on-demand from it in ~0.1-1s — "snapshot AS
  // template"). Default 0 because idle spares run opencode with no valid endpoint,
  // which hot-loops the CPU and saturates hosts; on-demand restore makes spawns
  // start clean (opencode boots with a real endpoint → calm). Raise above
  // 0 only if you want pre-warmed spares back (and have fixed the idle-CPU cost).
  'warmpool.spare_multiplier': { type: 'number', default: 0, min: 0, max: 8, category: 'overcommit', description: 'Warm-pool idle-spare target multiplier. 0 = no running spares (on-demand restore from the snapshot template). >0 = floor(cfg.size × this) pre-warmed spares.' },
  // On-demand restore_clone is FAST (~1.7s) but DISABLED by default: CH v52's
  // virtio-net device intermittently fails to drain the host tap into the guest
  // RX ring after a MEMORY RESTORE — ~35% of inbound proxy connections hang ~6s
  // → the edge 503s → "OpenCode failed to load". Cold-boot VMs never restore and
  // never stall (verified: 12/12 inbound at ~1ms), and cold-boot is only ~3.2s
  // here (rootfs cached). So spawns cold-boot until CH restore is patched, at
  // which point flip this true to get the ~1.7s restore path back.
  'flags.ondemand_restore': { type: 'boolean', default: true, category: 'flags', description: 'Use restore_clone (fast ~5-8s incl clone) instead of cold-boot (~20s). The CH-v52 restored virtio-net RX stall is fixed by prefault=on in restoreClone (eager memory load → no demand-paging contention; verified 6/6 single + 8/8 idle-concurrent clean). CAVEAT: restored VMs stay load-sensitive — under heavy concurrent restores on one host they can still stall; cold-boot is immune. Burst hardening = a per-host concurrent-restore admission cap (cold-boot fallback when loaded), not yet implemented. Set false to force reliable cold-boot everywhere.' },
  // Spawn capture='stateful' templates by CoW-forking their warm snapshot
  // (restore_clone) instead of cold-booting. ON by default since 2026-06-09:
  // validated e2e in prod — warm fork served HTTP in ~2.3s vs 14-18s cold on
  // the same template, and snapshots now auto-build on every ready host via
  // the warm-pool maintain loop. Cold-boot is always the fallback, so a
  // missing/wrong-shape/wrong-host snapshot or attached volumes just give a
  // normal cold-boot. See docs/stateful-templates.md.
  'flags.stateful_templates': { type: 'boolean', default: true, category: 'flags', description: 'Spawn capture=stateful templates via warm-snapshot CoW-fork (restore_clone). ON by default; cold-boot is always the fallback (missing snapshot, shape mismatch, volumes attached).' },
  // ── feature flags. Operator kill-switch: default true == no change.
  'flags.sandbox_creation_enabled': { type: 'boolean', default: true, category: 'flags', description: 'Master switch for new customer sandbox creation (POST /v1/sandboxes). Admins exempt. Set false to pause creation fleet-wide during an incident without a deploy.' },
  // EXPERIMENTAL on-demand app deployments (/v1/apps). OFF by default → the whole
  // namespace 404s and no apps code, service, or DB query runs (feature invisible).
  // Per-org dark-launch via limits.org_overrides[orgId].apps. See appsEnabled().
  'flags.apps_enabled': { type: 'boolean', default: false, category: 'flags', description: 'EXPERIMENTAL on-demand app deployments (/v1/apps). OFF = the namespace 404s and no apps code runs. Per-org dark-launch via limits.org_overrides[orgId].apps.' },
  // Persistent volumes (/v1/volumes). OFF by default → the namespace 404s, is
  // ABSENT from the OpenAPI spec + generated SDKs, and the dashboard tab hides.
  // Per-org override via limits.org_overrides[orgId].volumes. See volumesEnabled().
  'flags.volumes_enabled': { type: 'boolean', default: false, category: 'flags', description: 'Persistent volumes (/v1/volumes). OFF = the namespace 404s, is hidden from the OpenAPI spec/SDK, and the dashboard tab is hidden. Per-org override via limits.org_overrides[orgId].volumes.' },
  // Vendor-compatibility endpoints — let an unmodified third-party sandbox SDK
  // talk to Platinum by pointing it at us. OFF by default → the compat routes
  // 404 and no compat code runs. Each vendor gates independently. See
  // apps/api/src/compat/*. Requires the per-vendor domain env (e.g. PT_E2B_DOMAIN).
  'flags.compat_e2b_enabled':     { type: 'boolean', default: false, category: 'flags', description: 'SDK compatibility control plane. OFF = /api/e2b plus configured API/envd hosts return 404.' },
  'flags.compat_daytona_enabled': { type: 'boolean', default: false, category: 'flags', description: 'SDK compatibility control plane. OFF = /api/daytona plus root sandbox/toolbox aliases return 404.' },
  // Storage metering. OFF by default: turning it on starts billing every
  // sandbox's disk (disk_gb) per GiB-hour at pricing.storage_gb_hour_micros —
  // for RUNNING sandboxes (on top of cpu+ram) AND STOPPED ones (disk-only, no
  // compute), matching a running+standby storage model. Until it's
  // flipped on, billing is cpu+ram only (the prior behavior), so this ships
  // with zero invoice impact and you enable it deliberately.
  'flags.bill_storage': { type: 'boolean', default: false, category: 'flags', description: 'Meter sandbox disk (disk_gb) per GiB-hour for running AND stopped sandboxes. OFF = cpu+ram only (legacy). Flip on to charge for persisted disk, standby storage included.' },
  // ── per-org capacity limits (tiers). Defaults equal the legacy env caps, so
  // an empty override map == current behavior. `org_overrides` is the tiers
  // mechanism: a JSON map {"<orgId>":{"inflight":M}} — an org present here gets
  // its own caps; any org absent falls back to the defaults.
  //
  // NOTE: there is NO standalone "max sandboxes" count cap (removed 2026-07-24).
  // The number of sandboxes an org can run is ALREADY bounded by the aggregate
  // resource POOL (limits.org_max_total_*) divided by the per-sandbox MIN floor
  // (limits.min_*) — a separate arbitrary count was redundant and could contradict
  // the pool. orgMaxSandboxes() derives the display value from pool ÷ min.
  'limits.org_max_inflight':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_INFLIGHT ?? '10'),  min: 1, max: 1_000_000, category: 'limits', description: 'Default max in-flight (provisioning/starting) sandboxes per org — a burst/stampede guard on the create pipeline, NOT a resource cap (the pool governs total resources).' },
  'limits.org_max_templates': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TEMPLATES ?? '10'), min: 1, max: 1_000_000, category: 'limits', description: 'Default max base templates per org. Per-org overrides via limits.org_overrides.' },
  // Per-SANDBOX SPEC ceilings — the max size ONE sandbox may be, resolved per-org
  // (override > tier > this default), enforced on create + resize (see orgSpecLimits).
  // Default = the FREE tier: an UNASSIGNED org (a new/personal workspace) is capped at
  // free, NOT unlimited. Only an org explicitly on a higher tier/override gets more (up
  // to the absolute create-schema max — sandboxes.ts cpu.max=16 etc. — which Zod enforces
  // as the hard ceiling, so a tier value above it can't take effect).
  'limits.org_max_cpu':     { type: 'number', default: parseInt(process.env.PT_ORG_MAX_CPU ?? '2'),      min: 1,   max: 16,     category: 'limits', description: 'Default (free-tier) max vCPU per SINGLE sandbox for an unassigned org. Per-tier via limits.tiers[tier].maxCpu, per-org via limits.org_overrides[org].maxCpu.' },
  'limits.org_max_ram_mb':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_RAM_MB ?? '2048'), min: 128, max: 32768,  category: 'limits', description: 'Default (free-tier) max RAM (MB) per SINGLE sandbox. Per-tier via limits.tiers[tier].maxRamMb.' },
  'limits.org_max_disk_gb': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_DISK_GB ?? '10'),  min: 1,   max: 100,    category: 'limits', description: 'Default (free-tier) max disk (GB) per SINGLE sandbox. Per-tier via limits.tiers[tier].maxDiskGb.' },
  // Per-ORG AGGREGATE resource pool — the TOTAL vCPU / RAM summed across all of an
  // org's currently-allocated (running/starting/provisioning) sandboxes, the Daytona
  // model. 0 = UNLIMITED (the default, so this is a no-op until a tier/override sets a
  // ceiling). Enforced in the spawn advisory lock + resize + start. Stopped/archived
  // sandboxes free the pool (they free host CPU/RAM), matching per-host cpu_allocated.
  'limits.org_max_total_cpu':     { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TOTAL_CPU ?? '32'),     min: 0, max: 1_000_000, category: 'limits', description: 'Default (free-tier) per-org AGGREGATE vCPU pool: max total vCPU across all RUNNING sandboxes for an unassigned org. 0 = unlimited (enterprise). Per-tier via limits.tiers[tier].maxTotalCpu.' },
  'limits.org_max_total_ram_mb':  { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TOTAL_RAM_MB ?? '65536'), min: 0, max: 1_000_000_000, category: 'limits', description: 'Default (free-tier) per-org AGGREGATE RAM pool (MB) across all RUNNING sandboxes. 0 = unlimited. Per-tier via limits.tiers[tier].maxTotalRamMb.' },
  'limits.org_max_total_disk_gb': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_TOTAL_DISK_GB ?? '320'), min: 0, max: 10_000_000, category: 'limits', description: 'Default (free-tier) per-org AGGREGATE disk pool (GB) across all RUNNING sandboxes. 0 = unlimited. Per-tier via limits.tiers[tier].maxTotalDiskGb.' },
  // Per-SANDBOX FLOOR — the SMALLEST a sandbox may be, GLOBAL (a boot-safety floor, not
  // a per-tier policy: too little RAM and the in-VM agent won't boot → a spurious
  // failed-start that looks like a platform bug). Enforced on create + resize for
  // everyone (no admin bypass — a broken box is broken for anyone). Effective floor =
  // max(this, the template's own minimum). Admin-tunable in the config editor.
  'limits.min_cpu':     { type: 'number', default: parseInt(process.env.PT_MIN_CPU ?? '1'),      min: 1,   max: 16,    category: 'limits', description: 'Per-sandbox FLOOR: min vCPU any sandbox may request (create + resize reject below this).' },
  'limits.min_ram_mb':  { type: 'number', default: parseInt(process.env.PT_MIN_RAM_MB ?? '256'), min: 128, max: 32768, category: 'limits', description: 'Per-sandbox FLOOR: min RAM (MB). Below this the in-VM agent may fail to boot.' },
  'limits.min_disk_gb': { type: 'number', default: parseInt(process.env.PT_MIN_DISK_GB ?? '1'),  min: 1,   max: 100,   category: 'limits', description: 'Per-sandbox FLOOR: min disk (GB) any sandbox may request.' },
  // Per-ORG spawn rate bucket, checked alongside the per-IP one (PT_SPAWN_RATE_PER_S).
  // The IP bucket is trivially defeated by rotating source IPs with one valid
  // token; an org identity cannot be rotated. Both are live-reloadable here.
  'limits.spawn_org_rate_per_s': { type: 'number', default: 20, min: 0, max: 1000, category: 'limits', description: 'Per-ORG sandbox-spawn request rate (req/s sustained), across every IP and user in the org. Deliberately looser than the per-IP bucket: it is an anti-flood ceiling, not a fair-share quota. 0 disables the org bucket. Independent of PT_SPAWN_RATE_PER_S (the per-IP bucket). Note: in-memory per CP process, so on a multi-CP or blue-green-overlap deploy the effective rate is N x this value.' },
  'limits.spawn_org_burst':      { type: 'number', default: 100, min: 1, max: 10000, category: 'limits', description: 'Burst size for the per-org spawn bucket. Must comfortably exceed a legitimate fan-out (an org may hold 25-500 sandboxes by tier and creates them in bursts), so only abuse trips it.' },
  // EXPERIMENTAL apps quota (flags.apps_enabled). Default max live apps per org.
  'limits.org_max_apps': { type: 'number', default: parseInt(process.env.PT_ORG_MAX_APPS ?? '5'), min: 0, max: 1_000_000, category: 'limits', description: 'Default max live apps per org (EXPERIMENTAL /v1/apps). Per-org overrides via limits.org_overrides[orgId].apps.' },
  // EXPERIMENTAL apps — GitHub App creds for the zero-friction "connect GitHub"
  // flow (register the App ONCE by hand, paste id/key/secret here or via env).
  // Empty = the App connect flow is disabled; PAT connections still work.
  'github.app_id':          { type: 'string', default: process.env.GITHUB_APP_ID ?? '',          category: 'github', description: 'GitHub App id (or client id) — iss claim for installation-token JWTs.' },
  'github.app_slug':        { type: 'string', default: process.env.GITHUB_APP_SLUG ?? '',        category: 'github', description: 'GitHub App slug → the install URL github.com/apps/<slug>/installations/new.' },
  'github.app_private_key': { type: 'string', default: process.env.GITHUB_APP_PRIVATE_KEY ?? '', category: 'github', description: 'GitHub App private key (PEM). Signs the RS256 JWT that mints installation tokens.' },
  'github.app_client_id':     { type: 'string', default: process.env.GITHUB_APP_CLIENT_ID ?? '',     category: 'github', description: 'GitHub App OAuth client id (verify installer via code→user token).' },
  'github.app_client_secret': { type: 'string', default: process.env.GITHUB_APP_CLIENT_SECRET ?? '', category: 'github', description: 'GitHub App OAuth client secret.' },
  'github.webhook_secret':  { type: 'string', default: process.env.GITHUB_WEBHOOK_SECRET ?? '',   category: 'github', description: 'GitHub App webhook secret — verifies X-Hub-Signature-256 on the shared app webhook.' },
  // Named tiers: a tier bundles {sandboxes,inflight,templates}. An org is put on
  // a tier via limits.org_overrides[orgId].tier; the tier supplies the base caps.
  // Tiers are pure UI/operator convenience — the resolver still reads numbers, so
  // an org can also carry explicit per-field numbers that override its tier.
  'limits.tiers':             { type: 'json',   default: { free: { inflight: 10, templates: 10, maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10, maxTotalCpu: 32, maxTotalRamMb: 65536, maxTotalDiskGb: 320 }, pro: { inflight: 25, templates: 50, maxCpu: 8, maxRamMb: 16384, maxDiskGb: 50, maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 2000 }, enterprise: { inflight: 50, templates: 500, maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100, maxTotalCpu: 0, maxTotalRamMb: 0, maxTotalDiskGb: 0 } }, category: 'limits', description: 'Named limit tiers. inflight/templates cap counts; maxCpu/maxRamMb/maxDiskGb cap the SIZE of one sandbox; maxTotalCpu/maxTotalRamMb/maxTotalDiskGb are the AGGREGATE resource pool across all running sandboxes (0 = unlimited — enterprise is unlimited so it never trips). There is NO sandbox-count cap: the max number of sandboxes is derived from pool ÷ per-sandbox min (limits.min_*). Assign an org via limits.org_overrides[orgId].tier; a blank/absent field falls back to the global default.' },
  'limits.org_overrides':     { type: 'json',   default: {},  category: 'limits', description: 'Per-org limit assignments: {"<orgId>":{"tier":"pro"}} to put an org on a named tier, or explicit {"sandboxes":N,"inflight":M,"templates":T} (explicit numbers override the tier). Absent orgs use the defaults above.' },
  // Retention: how many days a STOPPED sandbox may sit on local host disk
  // before the reconciler auto-archives it (stopped → tar+zstd to S3 → local
  // dir freed → state='archived'; a start re-fetches and resumes it — offload,
  // never delete). This is the DEFAULT/MAX an org's boxes get. An org can LOWER
  // it via limits.org_overrides[orgId].maxRetentionDays (or its tier), but the
  // resolver hard-clamps to RETENTION_CEILING_DAYS (30) — no org can raise it
  // above the platform ceiling. Persistent create defaults auto_archive_days to
  // this; the create handler then min()'s it with the ceiling.
  'limits.max_retention_days': { type: 'number', default: 7, min: 1, max: 30, category: 'limits', description: 'Default days a STOPPED sandbox stays on local disk before auto-archiving to S3 (offload, resumable, never deleted). Per-org lower via limits.org_overrides[orgId].maxRetentionDays or its tier. Hard platform ceiling is 30 days regardless.' },
  // Audit-log retention per org — the reconciler trims each org to its most-recent
  // auditMaxRows AND drops rows older than auditMaxAgeDays (org-scoped rows only;
  // platform-forensics rows with no org_id are exempt and kept indefinitely).
  'limits.audit_max_rows':     { type: 'number', default: 10000, min: 100, max: 10_000_000, category: 'limits', description: 'Max audit-log rows kept per org — the reconciler trims each org to its most-recent N. Per-org override via limits.org_overrides[orgId].auditMaxRows or its tier. Platform-forensics rows (no org_id) are exempt.' },
  'limits.audit_max_age_days': { type: 'number', default: parseInt(process.env.PT_AUDIT_RETENTION_DAYS ?? '90'), min: 1, max: 3650, category: 'limits', description: 'Max age (days) of an org’s audit-log rows before the reconciler purges them. Per-org override via limits.org_overrides[orgId].auditMaxAgeDays or its tier.' },
  // ── prepaid credits / Stripe billing ───────────────────────────────────
  // OFF by default: when on, the 60s usage sampler DEBITS each org's credit
  // balance (billing.ts) AND POST /v1/sandboxes is refused with 402 once an
  // org's balance hits zero. OFF == today's behavior exactly: usage events are
  // still written, but no balance is touched and creation is never gated. Flip
  // on deliberately once orgs have funded balances. Admins are exempt.
  'flags.billing_enforced': { type: 'boolean', default: false, category: 'flags', description: 'Prepaid-credit enforcement. ON = the 60s sampler debits balances, create/start/resume/restore/clone/fork 402 at balance <= 0 (billingGate.ts), and the reconciler stops running sandboxes once a balance has been negative longer than billing.negative_grace_minutes. OFF = metering only (legacy). Admins and internal orgs (bauth_organization.metadata.internal=true) are exempt; billing.enforce_org_allowlist scopes a pilot rollout. Fund trial credits (billing.trial_credit_usd) BEFORE flipping so new signups are not blocked at $0. ROLLBACK NOTE: builds older than the enforcement commit refuse to boot while this flag is true — flip it off before rolling back, or set PT_BILLING_ENFORCEMENT_OVERRIDE=i-know-what-im-doing in the old build\'s env.' },
  // Purchasable credit packs shown in the dashboard. usd is the price charged
  // via Stripe Checkout; the org receives usd × (1 + bonus_pct/100) of credit
  // (bonus_pct is a volume discount, optional). Edited live via the admin config.
  'billing.credit_packs':   { type: 'json',   default: [
    { id: 'starter', usd: 10 },
    { id: 'pro',     usd: 50 },
    { id: 'scale',   usd: 200 },
  ], category: 'billing', description: 'Purchasable credit packs: [{"id":"...","usd":N}]. Credited 1:1. (Optional bonus_pct per pack is supported but off by default — set it only if you want a volume discount.)' },
  // Custom "enter any amount" top-up alongside the fixed packs. enabled=false
  // hides it; min/max bound what a buyer may enter (no bonus on custom amounts).
  'billing.custom_amount':  { type: 'json',   default: { enabled: true, min_usd: 5, max_usd: 1000 },
    category: 'billing', description: 'Custom credit top-up: {"enabled":bool,"min_usd":N,"max_usd":M}. Lets buyers enter any amount in [min,max]; credited 1:1 (no bonus).' },
  // One-time signup grant so a fresh org can evaluate before paying. Granted
  // ONLY by the signup personal-org hook (auth/index.ts user.create.after) —
  // deliberately NEVER on POST /v1/auth/orgs, which would let one account farm
  // the grant by looping org creation. Idempotent per org via the ledger's
  // UNIQUE idempotency key. 0 disables the grant.
  'billing.trial_credit_usd': { type: 'number', default: 10, category: 'billing', description: 'One-time trial credit (USD) granted to the personal org created at SIGNUP (not to later POST /v1/auth/orgs orgs — that would allow farming trial credits by looping org creation). 0 = no trial. Affects future signups only; idempotent per org.' },
  // Dashboard warning threshold. The banner is only shown when enforcement is
  // on — with it off a "low credits" warning would threaten consequences that
  // don't exist.
  'billing.low_balance_warn_usd': { type: 'number', default: 5, category: 'billing', description: 'Dashboard shows the low-credit warning banner when an org balance falls below this (USD). Only shown while flags.billing_enforced is on. 0 = warn only once the balance is exhausted.' },
  // How long a balance may sit below zero before the reconciler stops the
  // org's running sandboxes (stop, never delete — disk is kept and the boxes
  // restart after a top-up). The grace exists because debits land on a 60s
  // sampling cadence: a box legitimately runs a little past $0.
  'billing.negative_grace_minutes': { type: 'number', default: 60, category: 'billing', description: 'Minutes an org balance may stay negative before running sandboxes are auto-STOPPED (never deleted) by the reconciler. Applies only while flags.billing_enforced is on.' },
  // Pilot-rollout scope for enforcement. Non-empty = ONLY these org ids are
  // enforced (gated + debited + reaped); everyone else stays metering-only.
  // Empty [] = enforcement applies to all orgs. Lets real-money enforcement
  // roll out org-by-org instead of a cluster-wide flip.
  'billing.enforce_org_allowlist': { type: 'json', default: [], category: 'billing', description: 'Org ids to scope billing enforcement to: ["org_..."]. Empty = all orgs. Ignored while flags.billing_enforced is off.' },
  // ── placement / regions ──────────────────────────────────────────────────
  // The public↔datacenter map used both for scheduling and for the region a user
  // picks. Users only ever see/select the PUBLIC region; a host self-reports a raw
  // datacenter (hosts.region) that MUST appear under exactly one region here to be
  // placeable + to render (else its templates/sandboxes would show the raw DC).
  // Edit to add a region or move a datacenter between regions — live, no deploy.
  // Default seeded from code (regionsDefault.ts); blanking to {} falls back to it.
  'placement.regions': { type: 'json', default: DEFAULT_REGIONS, category: 'placement', description: 'Public region → datacenters map: {"<region>":{"label":"...","datacenters":["<dc>",...]}}. Users pick the public region; each host self-reports a raw datacenter that must be listed under exactly one region to be reachable and to display as that region.' },
};

// Key constants so wiring code can't typo a key (a typo would silently read the
// wrong/no key). Use these at call sites, not raw strings.
export const K = {
  CPU_PRICE:        'pricing.cpu_second_micros',
  RAM_PRICE:        'pricing.ram_gib_second_micros',
  STORAGE_PRICE:    'pricing.storage_gb_hour_micros',
  COMPETITOR_REF:   'pricing.competitor_reference',
  PLATINUM_FACTOR:  'pricing.platinum_target_factor',
  INFRA_COST_HOST_HR: 'pricing.infra_cost_per_host_hour_usd',
  CPU_REFUSE_PCT:   'overcommit.host_cpu_refuse_pct',
  CPU_ALLOC_RATIO:  'overcommit.cpu_alloc_ratio',
  RAM_ALLOC_RATIO:  'overcommit.ram_alloc_ratio',
  WARMPOOL_SPARE_MULT: 'warmpool.spare_multiplier',
  ONDEMAND_RESTORE: 'flags.ondemand_restore',
  STATEFUL_TEMPLATES: 'flags.stateful_templates',
  SANDBOX_CREATE:   'flags.sandbox_creation_enabled',
  GITHUB_APP_ID:          'github.app_id',
  GITHUB_APP_SLUG:        'github.app_slug',
  GITHUB_APP_PRIVATE_KEY: 'github.app_private_key',
  GITHUB_APP_CLIENT_ID:     'github.app_client_id',
  GITHUB_APP_CLIENT_SECRET: 'github.app_client_secret',
  GITHUB_WEBHOOK_SECRET:  'github.webhook_secret',
  APPS_ENABLED:     'flags.apps_enabled',
  VOLUMES_ENABLED:  'flags.volumes_enabled',
  COMPAT_E2B_ENABLED:     'flags.compat_e2b_enabled',
  COMPAT_DAYTONA_ENABLED: 'flags.compat_daytona_enabled',
  BILL_STORAGE:     'flags.bill_storage',
  ORG_MAX_INFLIGHT: 'limits.org_max_inflight',
  ORG_MAX_TEMPLATES:'limits.org_max_templates',
  ORG_MAX_CPU:      'limits.org_max_cpu',
  ORG_MAX_RAM_MB:   'limits.org_max_ram_mb',
  ORG_MAX_DISK_GB:  'limits.org_max_disk_gb',
  ORG_MAX_TOTAL_CPU:     'limits.org_max_total_cpu',
  ORG_MAX_TOTAL_RAM_MB:  'limits.org_max_total_ram_mb',
  ORG_MAX_TOTAL_DISK_GB: 'limits.org_max_total_disk_gb',
  MIN_CPU:               'limits.min_cpu',
  MIN_RAM_MB:            'limits.min_ram_mb',
  MIN_DISK_GB:           'limits.min_disk_gb',
  ORG_MAX_APPS:     'limits.org_max_apps',
  SPAWN_ORG_RATE_PER_S: 'limits.spawn_org_rate_per_s',
  SPAWN_ORG_BURST:      'limits.spawn_org_burst',
  ORG_OVERRIDES:    'limits.org_overrides',
  TIERS:            'limits.tiers',
  MAX_RETENTION_DAYS: 'limits.max_retention_days',
  AUDIT_MAX_ROWS:     'limits.audit_max_rows',
  AUDIT_MAX_AGE_DAYS: 'limits.audit_max_age_days',
  BILLING_ENFORCED: 'flags.billing_enforced',
  CREDIT_PACKS:     'billing.credit_packs',
  CUSTOM_AMOUNT:    'billing.custom_amount',
  TRIAL_CREDIT_USD: 'billing.trial_credit_usd',
  LOW_BALANCE_WARN_USD: 'billing.low_balance_warn_usd',
  NEGATIVE_GRACE_MINUTES: 'billing.negative_grace_minutes',
  ENFORCE_ORG_ALLOWLIST: 'billing.enforce_org_allowlist',
  REGIONS:          'placement.regions',
} as const;

const REFRESH_MS = 20_000;
const cache = new Map<string, number | boolean | string>();
let everLoaded = false;

function isValid(def: CfgDef, v: unknown): boolean {
  if (def.type === 'number')  return typeof v === 'number'  && Number.isFinite(v) && (def.min === undefined || v >= def.min) && (def.max === undefined || v <= def.max);
  if (def.type === 'boolean') return typeof v === 'boolean';
  if (def.type === 'json')    return v !== null && typeof v === 'object'; // jsonb object (arrays/objects ok), never a scalar
  return typeof v === 'string';
}

// Load all overrides from the DB into the cache. Never throws — on DB error it
// keeps the last-known cache (or, if never loaded, leaves it empty == defaults).
export async function loadConfig(): Promise<void> {
  try {
    const rows = await db.select().from(appConfig);
    const next = new Map<string, number | boolean | string>();
    for (const r of rows) {
      const def = REGISTRY[r.key];
      if (!def) continue; // unknown/retired key — ignore
      const v = r.value as unknown;
      if (isValid(def, v)) next.set(r.key, v as any);
      else console.warn(`[config] ignoring out-of-bounds ${r.key}=${JSON.stringify(v)} — using default ${JSON.stringify(def.default)}`);
    }
    cache.clear();
    for (const [k, v] of next) cache.set(k, v);
    everLoaded = true;
  } catch (e: any) {
    console.warn(`[config] load failed (${e?.message ?? e}); using ${everLoaded ? 'last-known cache' : 'code defaults'}`);
  }
}

export function startConfigRefresh(): void {
  setInterval(() => { void loadConfig(); }, REFRESH_MS).unref();
}

function effective(key: string): number | boolean | string | object {
  const def = REGISTRY[key];
  if (!def) throw new Error(`config: unknown key '${key}' (not in REGISTRY)`); // programmer error; keys are constants
  return cache.has(key) ? (cache.get(key) as any) : def.default;
}

// Hot-path accessors — synchronous, cache-only, never throw on a valid key.
export const cfgNumber = (key: string): number  => Number(effective(key));
export const cfgBool   = (key: string): boolean => Boolean(effective(key));
export const cfgString = (key: string): string  => String(effective(key));
export const cfgJson   = <T = any>(key: string): T => effective(key) as T;

// Per-org capacity limits. Resolution per field is: an explicit number on the
// org's override entry wins; else the org's named tier (limits.tiers[entry.tier])
// supplies it; else the global default. So {tier:"pro"} adopts the pro caps,
// {tier:"pro",templates:9999} adopts pro but bumps templates, and a bare
// {sandboxes:N,...} (legacy, no tier) keeps working unchanged. Never throws: any
// malformed map/tier yields defaults.
// Hard platform ceiling on auto-archive retention. No org — via override, tier,
// or the config default — can keep a stopped box on local disk longer than this
// before it's offloaded to S3. Hardcoded (not an env knob) on purpose.
export const RETENTION_CEILING_DAYS = 30;

export function orgLimits(orgId: string): { inflight: number; templates: number; maxRetentionDays: number; auditMaxRows: number; auditMaxAgeDays: number } {
  const clampRet = (n: number) => Math.min(Math.max(1, n), RETENTION_CEILING_DAYS);
  const def = {
    inflight: cfgNumber(K.ORG_MAX_INFLIGHT),
    templates: cfgNumber(K.ORG_MAX_TEMPLATES),
    maxRetentionDays: clampRet(cfgNumber(K.MAX_RETENTION_DAYS)),
    auditMaxRows: cfgNumber(K.AUDIT_MAX_ROWS),
    auditMaxAgeDays: cfgNumber(K.AUDIT_MAX_AGE_DAYS),
  };
  try {
    type OvEntry = { tier?: string; inflight?: number; templates?: number; maxRetentionDays?: number; auditMaxRows?: number; auditMaxAgeDays?: number };
    const map = cfgJson<Record<string, OvEntry>>(K.ORG_OVERRIDES) || {};
    const o = map?.[orgId];
    if (!o) return def;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
    const pick = (k: 'inflight' | 'templates' | 'maxRetentionDays' | 'auditMaxRows' | 'auditMaxAgeDays'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit > 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
      return def[k];
    };
    // maxRetentionDays is hard-clamped to the ceiling: an org can LOWER it, never
    // raise it above 30 (a bogus 9999 override falls back to the ceiling).
    return {
      inflight: pick('inflight'),
      templates: pick('templates'),
      maxRetentionDays: clampRet(pick('maxRetentionDays')),
      auditMaxRows: pick('auditMaxRows'),
      auditMaxAgeDays: pick('auditMaxAgeDays'),
    };
  } catch { return def; }
}

// DERIVED max sandbox COUNT — there is no standalone count cap (removed 2026-07-24).
// The number of sandboxes an org can run is already bounded by the aggregate resource
// POOL ÷ the per-sandbox MIN floor: with a 1 vCPU / 256 MB / 1 GB minimum and a free
// pool of 32 vCPU / 64 GiB / 320 GB, that's min(32, 256, 320) = 32 smallest sandboxes.
// The BINDING dimension wins. Returns null = UNLIMITED (pool unlimited on every
// dimension, e.g. enterprise) — the box is then bounded only by physical host capacity.
// Display-only: creation is gated by the pool + per-sandbox size, never by this number.
export function orgMaxSandboxes(orgId: string): number | null {
  const pool = orgPoolLimits(orgId);
  const min = sandboxSpecMin();
  const cands: number[] = [];
  if (pool.maxTotalCpu    > 0) cands.push(Math.floor(pool.maxTotalCpu    / Math.max(1, min.cpu)));
  if (pool.maxTotalRamMb  > 0) cands.push(Math.floor(pool.maxTotalRamMb  / Math.max(1, min.ramMb)));
  if (pool.maxTotalDiskGb > 0) cands.push(Math.floor(pool.maxTotalDiskGb / Math.max(1, min.diskGb)));
  if (cands.length === 0) return null;          // pool unlimited on all dimensions
  return Math.max(1, Math.min(...cands));
}

// Per-SANDBOX spec ceilings for an org (max size of ONE sandbox). Same resolution as
// orgLimits(): explicit number on the org override wins, else its named tier, else the
// global default (which equals the create-schema hard max, so unset == no-op). Enforced
// on create + resize (enforceSpecCaps in api/sandboxes.ts). A returned cap ABOVE the
// create-schema max is harmless — Zod rejects the oversized request before this runs, so
// these only ever TIGHTEN. Never throws: a malformed map/tier yields the defaults.
export function orgSpecLimits(orgId: string): { maxCpu: number; maxRamMb: number; maxDiskGb: number } {
  const def = {
    maxCpu:    cfgNumber(K.ORG_MAX_CPU),
    maxRamMb:  cfgNumber(K.ORG_MAX_RAM_MB),
    maxDiskGb: cfgNumber(K.ORG_MAX_DISK_GB),
  };
  try {
    type OvEntry = { tier?: string; maxCpu?: number; maxRamMb?: number; maxDiskGb?: number };
    const map = cfgJson<Record<string, OvEntry>>(K.ORG_OVERRIDES) || {};
    const o = map?.[orgId];
    if (!o) return def;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
    const pick = (k: 'maxCpu' | 'maxRamMb' | 'maxDiskGb'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit > 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier > 0) return fromTier;
      return def[k];
    };
    return { maxCpu: pick('maxCpu'), maxRamMb: pick('maxRamMb'), maxDiskGb: pick('maxDiskGb') };
  } catch { return def; }
}

// Per-ORG AGGREGATE resource pool (Daytona model): the max TOTAL vCPU / RAM an org may
// have RUNNING at once, summed across all its allocated sandboxes. Same resolution as
// orgLimits/orgSpecLimits (explicit override > tier > default). A returned 0 means
// UNLIMITED (no pool cap) — the default, and what enterprise resolves to, so Kortix is
// never gated. Unlike the spec/count caps a per-field 0 is a MEANINGFUL value here
// (unlimited), so the pick() treats a finite >= 0 override/tier value as authoritative
// (0 = "explicitly unlimited") and only falls through when the field is absent/NaN.
// Never throws: a malformed map/tier yields the defaults.
export function orgPoolLimits(orgId: string): { maxTotalCpu: number; maxTotalRamMb: number; maxTotalDiskGb: number } {
  const def = {
    maxTotalCpu:    cfgNumber(K.ORG_MAX_TOTAL_CPU),
    maxTotalRamMb:  cfgNumber(K.ORG_MAX_TOTAL_RAM_MB),
    maxTotalDiskGb: cfgNumber(K.ORG_MAX_TOTAL_DISK_GB),
  };
  try {
    type OvEntry = { tier?: string; maxTotalCpu?: number; maxTotalRamMb?: number; maxTotalDiskGb?: number };
    const map = cfgJson<Record<string, OvEntry>>(K.ORG_OVERRIDES) || {};
    const o = map?.[orgId];
    if (!o) return def;
    const tiers = cfgJson<Record<string, OvEntry>>(K.TIERS) || {};
    const base = (o.tier && tiers[o.tier]) ? tiers[o.tier] : {};
    // 0 is a valid value (unlimited), so accept any finite >= 0; absent → fall through.
    const pick = (k: 'maxTotalCpu' | 'maxTotalRamMb' | 'maxTotalDiskGb'): number => {
      const explicit = Number(o[k]);   if (Number.isFinite(explicit) && explicit >= 0) return explicit;
      const fromTier = Number(base[k]); if (Number.isFinite(fromTier) && fromTier >= 0) return fromTier;
      return def[k];
    };
    return { maxTotalCpu: pick('maxTotalCpu'), maxTotalRamMb: pick('maxTotalRamMb'), maxTotalDiskGb: pick('maxTotalDiskGb') };
  } catch { return def; }
}

// Per-sandbox FLOOR (global, boot-safety) — the smallest cpu/ram/disk a sandbox may be.
// Enforced on create + resize for everyone; the effective floor is max(this, the
// template's own minimum). Live-tunable in the admin config editor (category 'limits').
export function sandboxSpecMin(): { cpu: number; ramMb: number; diskGb: number } {
  return { cpu: cfgNumber(K.MIN_CPU), ramMb: cfgNumber(K.MIN_RAM_MB), diskGb: cfgNumber(K.MIN_DISK_GB) };
}

// EXPERIMENTAL apps gate. Global master off (flags.apps_enabled) → nobody, the
// feature is invisible. Otherwise admins always pass (dogfood, mirrors
// sandbox_creation_enabled); org callers pass unless a per-org override
// explicitly opts them OUT (limits.org_overrides[orgId].apps === false), which
// lets you dark-launch to a subset without a global flip. Never throws.
export function appsEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.APPS_ENABLED)) return false;
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { apps?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.apps !== false;
  } catch { return true; }
}

// Volumes gate — same shape as appsEnabled(). Master flag off → nobody; admin
// bypasses when on; otherwise honour a per-org override (default on for orgs
// once the master flag is enabled).
export function volumesEnabled(orgId: string, isAdmin: boolean): boolean {
  if (!cfgBool(K.VOLUMES_ENABLED)) return false;
  if (isAdmin) return true;
  try {
    const map = cfgJson<Record<string, { volumes?: boolean }>>(K.ORG_OVERRIDES) || {};
    return map?.[orgId]?.volumes !== false;
  } catch { return true; }
}

// Per-org live-app quota. Explicit override number wins, else the tier's, else
// the global default. Same resolution shape as orgLimits(); never throws.
export function orgMaxApps(orgId: string): number {
  const def = cfgNumber(K.ORG_MAX_APPS);
  try {
    const map = cfgJson<Record<string, { tier?: string; apps?: number }>>(K.ORG_OVERRIDES) || {};
    const o = map?.[orgId];
    if (!o) return def;
    const explicit = Number(o.apps);
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
    const tiers = cfgJson<Record<string, { apps?: number }>>(K.TIERS) || {};
    const fromTier = Number(o.tier && tiers[o.tier] ? tiers[o.tier].apps : NaN);
    if (Number.isFinite(fromTier) && fromTier >= 0) return fromTier;
    return def;
  } catch { return def; }
}

// For the admin GET — every key with its effective value, default, and source.
export function effectiveConfig() {
  return Object.entries(REGISTRY).map(([key, def]) => ({
    key,
    category: def.category,
    type: def.type,
    description: def.description,
    default: def.default,
    value: cache.has(key) ? cache.get(key) : def.default,
    source: cache.has(key) ? 'db' : 'default',
    ...(def.min !== undefined ? { min: def.min } : {}),
    ...(def.max !== undefined ? { max: def.max } : {}),
  }));
}

// Validated write. Throws on unknown key or out-of-bounds value (caller -> 400).
export async function setConfig(key: string, value: unknown, updatedBy: string): Promise<{ old: unknown; value: unknown }> {
  const def = REGISTRY[key];
  if (!def) throw new Error(`unknown config key: ${key}`);
  if (!isValid(def, value)) {
    const bounds = def.type === 'number' && def.min !== undefined ? ` in [${def.min}, ${def.max}]` : '';
    throw new Error(`invalid value for ${key}: expected ${def.type}${bounds}, got ${JSON.stringify(value)}`);
  }
  const old = cache.has(key) ? cache.get(key) : def.default;
  await db.insert(appConfig).values({ key, value: value as any, updatedBy, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appConfig.key, set: { value: value as any, updatedBy, updatedAt: new Date() } });
  await loadConfig();
  return { old, value };
}

// Revert a key to its default (deletes the override row).
export async function resetConfig(key: string, _updatedBy: string): Promise<void> {
  if (!REGISTRY[key]) throw new Error(`unknown config key: ${key}`);
  await db.delete(appConfig).where(eq(appConfig.key, key));
  await loadConfig();
}
