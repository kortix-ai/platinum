#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { assertSuiteSafety, loadCatalog, parseSelection, resolveCatalog, validateCatalog } from "./catalog";
import type { Tier } from "./catalog";

/**
 * Platinum's executable user-flow map.
 *
 * This file is the source of truth for what users can do, which surfaces must
 * agree, which edge cases matter, and which existing suites prove each claim.
 * It does not replace focused tests. It makes omissions and drift visible.
 *
 * Commands:
 *   bun tests/test.ts validate
 *   bun tests/test.ts list [surface]
 *   bun tests/test.ts inventory
 *   bun tests/test.ts run offline
 *   bun tests/test.ts run <suite-id> [suite-id...]
 *   bun tests/test.ts plan baseline|<feature-id>... [--tier <tier>]
 *   bun tests/test.ts run baseline|feature:<id>... [--tier <tier>]
 *   bun tests/test.ts recorder <flow-id> > /tmp/flow.mjs
 */

type Surface = "rest" | "web" | "sdk-ts" | "sdk-py" | "cli" | "mcp" | "host" | "edge";
type RecorderStep =
  | { action: "login"; caption: string }
  | { action: "goto"; path: string; caption: string }
  | { action: "click"; selector: string; caption: string }
  | { action: "expect"; selector: string; caption: string };

type Flow = {
  id: string;
  journey: string;
  surfaces: Surface[];
  suites: string[];
  edgeCases: string[];
  recorder?: RecorderStep[];
  gap?: string;
};

type Suite = {
  id: string;
  tier: Tier;
  command: string[];
  cwd?: string;
  description: string;
};

export const suites: Suite[] = [
  { id: "flow-contract", tier: "offline", command: ["bun", "tests/test.ts", "validate"], description: "Flow-map invariants and referenced-file checks" },
  { id: "catalog-contract", tier: "offline", command: ["bun", "test", "tests/catalog.test.ts"], description: "Real baseline/feature selection, inherited offline coverage, tier exclusions and live-execution safety" },
  { id: "ci-lifecycle", tier: "offline", command: ["bun", "test", "infra/ci/lifecycle.test.ts", "infra/ci/controller.test.ts", "infra/ci/runs.test.ts", "infra/ci/dispatch.test.mjs", "infra/ci/lanes.test.ts", "infra/ci/expr.test.ts"], description: "One-guest CI allocation, isolated execution lanes, label-filter concurrency, cancellation, durable cleanup and exact-SHA deployment dispatch" },
  { id: "ci-lifecycle-live", tier: "development", command: ["bun", "verify/ci-lifecycle-e2e.ts"], description: "QA-only lost create response, allocator SIGKILL recovery and cancellation with real sandbox deletion" },
  { id: "ci-expiry", tier: "offline", command: ["python3", "-m", "unittest", "discover", "-s", "infra/ci", "-p", "*_test.py"], description: "Independent six-hour CI expiration, ownership fences and pagination-safe deletion" },
  { id: "giga-harness", tier: "offline", command: ["python3", "-m", "unittest", "discover", "-s", "verify/giga", "-p", "test_*.py"], description: "Load measurement, independent durability oracles, evidence validity and non-green failure/skip verdicts" },
  { id: "eval-honesty", tier: "offline", command: ["bash", "--noprofile", "--norc", "-c", "python3 -m unittest discover -s research_notes/autoeng-loop -p 'test_eval*.py' && python3 research_notes/autoeng-loop/redteam-sim/sim.py research_notes/autoeng-loop --smoke"], description: "Actual paired-evaluator falsification: missing cohorts/clients, invalid A/A references, retained correctness failures and protected sequential decisions; synthetic evidence, not live calibration" },
  { id: "native-http-calibration", tier: "integration", cwd: "apps/edge", command: ["bun", "--no-env-file", "run", "calibrate:runtime"], description: "Native runtime/OS qualification: two competing processes, 32 complete 64 MiB downloads; malformed, missing or partial responses hard-fail without retries; no database or live API" },
  { id: "giga-durability-live", tier: "development", command: ["python3", "verify/giga/giga.py", "run", "--target", "dev", "--parallel", "1", "--check", "wf.files.stop_start,wf.files.fork_isolation,wf.files.snapshot_clone", "--cost", "light"], description: "QA-only byte-exact file/mode/link preservation through resume, fork isolation and snapshot clone/restore; requires QA GIGA_TARGETS" },
  { id: "giga-load-nightly", tier: "manual", command: ["python3", "verify/giga/deploy/loadlab_nightly.py", "--target", "lane", "--no-alert"], description: "Isolated lane mixed-load battery with concurrent workflow/check probes and independent post-run cleanup guard; run on the bench CP" },
  { id: "api-unit", tier: "offline", cwd: "apps/api", command: ["bash", "-lc", "find src scripts -name '*.test.ts' ! -name '*.int.test.ts' | sort | xargs -n1 bun test"], description: "API route, policy, and failure-unit suites" },
  { id: "edge", tier: "offline", cwd: "apps/edge", command: ["bun", "run", "test"], description: "Runtime-gated preview token and proxy request contracts" },
  { id: "proxy-streams", tier: "offline", command: ["bun", "tests/proxy-streams.ts"], description: "Runtime-gated real gateway sockets: truncation, stalled clients, healthy drains and exactly-once release; no database" },
  { id: "web-contract", tier: "offline", cwd: "apps/web", command: ["bun", "test", "test"], description: "Web discovery and date contracts" },
  { id: "user-agents", tier: "offline", cwd: "apps/api", command: ["bash", "--noprofile", "--norc", "-c", "bun --no-env-file test src/userAgents.test.ts && bun --no-env-file test src/automationPolicy.test.ts"], description: "Exact raw client identifiers, bounded asynchronous collection and public automation guidance" },
  { id: "user-agents-db", tier: "integration", cwd: "apps/api", command: ["bun", "--no-env-file", "test", "src/userAgents.int.test.ts"], description: "Raw User-Agent text, observation counts and first/last timestamps across real PostgreSQL upserts" },
  { id: "sdk-ts", tier: "offline", cwd: "packages/sdk-ts", command: ["bun", "test", "test/unit.test.ts", "test/process.test.ts", "test/process-transport.test.ts"], description: "TypeScript SDK transport, real-socket process streams and lifecycle contracts" },
  { id: "sdk-py", tier: "offline", cwd: "packages/sdk-py", command: ["python3", "-m", "pytest", "tests/test_unit.py", "tests/test_process_transport.py"], description: "Python SDK sync/async contracts and real-socket process streams" },
  { id: "cli", tier: "offline", cwd: "packages/cli", command: ["bun", "test"], description: "Real CLI subprocess contracts" },
  { id: "mcp", tier: "offline", cwd: "packages/mcp", command: ["bun", "test"], description: "MCP protocol, confinement, and tool contracts" },
  { id: "api-integration", tier: "integration", cwd: "apps/api", command: ["bash", "-lc", "find src scripts -name '*.int.test.ts' | sort | xargs -n1 bun test"], description: "API behavior against migrated PostgreSQL" },
  { id: "template-prepare", tier: "integration", cwd: "apps/api", command: ["bun", "test", "src/api/templates.prepare.int.test.ts"], description: "Tenant-authorized target-region preparation over real HTTP and separate PostgreSQL schemas, using fixture object-store transport without VM creation" },
  { id: "sdk-live", tier: "development", command: ["bash", "verify/sdk-parity.sh"], description: "Cross-SDK surface parity; live lifecycle remains env-gated" },
  { id: "rest-live", tier: "development", command: ["bash", "verify/feature-matrix-e2e.sh"], description: "Development sandbox data-plane lifecycle" },
  { id: "deep-live", tier: "development", command: ["bash", "verify/e2e-deep.sh"], description: "Development races, boundaries, and orphan checks" },
  { id: "reliability-live", tier: "development", command: ["bun", "verify/incident-reliability-e2e.ts"], description: "QA-only context/spec builds, multipart backup/restore, snapshot, archive, repeated resume and cleanup" },
  { id: "build-cap-live", tier: "development", command: ["bun", "verify/incident-build-cap-e2e.ts"], description: "Real rootfs grow-to-fit cap refusal; requires temporary QA-only 256 MB cap fixture and command-count readback" },
  { id: "host-reliability", tier: "integration", cwd: "hosts/host-agent", command: ["go", "test", "./internal/s3", "./internal/cas", "./internal/volseq", "./cmd/host-agent"], description: "Linux host storage, stream byte/version preservation, published full/delta index bytes and ownership, integrity gates, retry exhaustion and cancellation (also run by CI)" },
  { id: "guest-process", tier: "integration", cwd: "hosts/invm-agent", command: ["go", "test", "-race", "./cmd/invm-agent", "-run", "^TestProcLogsDoesNotCertifyUnreadFinalOutput$"], description: "Linux real-child final binary bytes after exit, SIGKILL and timeout; capped pages and direct-child reaping" },
  { id: "lifecycle-races", tier: "integration", cwd: "apps/api", command: ["bash", "-lc", "bun test src/api/sandboxes.archive-claim.int.test.ts && bun test src/duplicate-guest-ip.int.test.ts && bun test src/api/sandboxes.start-ip-conflict.int.test.ts"], description: "Atomic archive admission, stale completion fences, IP-aware unarchive placement and duplicate-IP detection against real PostgreSQL" },
  { id: "host-command-claims", tier: "integration", cwd: "apps/api", command: ["bash", "--noprofile", "--norc", "-c", "bun --no-env-file test src/hostCommandClaim.int.test.ts && bun --no-env-file test src/commandLongPoll.int.test.ts"], description: "Native PostgreSQL handoff and long-poll: archive caps, locked-row overlap, tied delete fences, host isolation and global work; separate processes, no guest execution" },
  { id: "sandbox-env", tier: "integration", cwd: "apps/api", command: ["bash", "-lc", "bun test src/sandboxEnvPatch.test.ts && bun test src/sandboxEnvPatch.int.test.ts"], description: "Real-Postgres environment merge/removal races, privacy, byte limits, slow-body deletion and storage policy" },
  { id: "archive-generation-live", tier: "development", command: ["bun", "verify/archive-generation-e2e.ts"], description: "QA-only repeated fresh archive generations, concurrent admission, start-during-upload, checksum proof and neighbour continuity" },
  { id: "client-surface-live", tier: "development", command: ["bun", "verify/client-surface-e2e.ts"], description: "QA-only real TS/Python sync+async, CLI and MCP stdio, binary/ranged files, managed processes/PTY, preview auth, secret injection and volumes" },
  { id: "secrets-live", tier: "development", command: ["bash", "verify/secrets-live-e2e.sh"], description: "Secret projection and plaintext non-disclosure" },
  { id: "compat-live", tier: "development", command: ["bash", "verify/compat/run.sh"], description: "Daytona and E2B compatibility lifecycle" },
  { id: "region-live", tier: "development", command: ["bash", "verify/region-e2e.sh"], description: "A region serves its own traffic: in-region image build, residency refusal, fan-out listing, cross-region proxy, health gauges" },
  { id: "regional-discovery", tier: "offline", cwd: "apps/api", command: ["bash", "-lc", "bun test src/crossRegionProxy.discovery.test.ts && bun test src/crossRegionProxy.compression.test.ts"], description: "Authenticated owner discovery, exactly one forwarded mutation and byte-correct compressed responses over real HTTP" },
  { id: "regional-clients", tier: "offline", cwd: "apps/api", command: ["bash", "-lc", "bun test src/regionalSandboxList.test.ts && bun test src/regionalCreate.test.ts && bun test src/api/regionalCreate.routes.test.ts && bun test src/api/regionalTemplateMutation.test.ts && bun test src/inlineTemplateName.test.ts && bun test ../web/test/regional-runtime-origin.test.mjs"], description: "Unified regional lists, stable pagination, region admission before builds, isolated image caches, owner-routed template cleanup and sandbox-pinned browser terminals" },
  { id: "admin-regions", tier: "offline", cwd: "apps/api", command: ["bash", "-lc", "bun test src/adminRegionOverview.test.ts src/adminRegionCapacity.test.ts src/adminCapacity.test.ts && bun test src/adminHostRegion.test.ts && bun test src/api/admin.regions.test.ts && bun test src/regionFanout.home.test.ts && bun test ../web/test/region-access-client.test.mjs ../web/test/datacenter-groups.test.mjs"], description: "Datacenter-grouped fleet and regional capacity, incomplete inventory, caller-authenticated host actions and additive organization grants" },
  { id: "admin-user-agents", tier: "offline", cwd: "apps/api", command: ["bun", "--no-env-file", "test", "src/api/adminUserAgents.test.ts"], description: "Only platform admins can read raw User-Agent observations; organization and machine roles are denied" },
  { id: "admin-user-agents-db", tier: "integration", cwd: "apps/api", command: ["bun", "--no-env-file", "test", "src/api/adminUserAgents.int.test.ts"], description: "Real PostgreSQL raw-header listing, optional email-like and literal-text filters, precise bigint counts and stable bounded pages" },
  { id: "api-origin", tier: "offline", cwd: "apps/api", command: ["bash", "-lc", "bun test src/regions.apiorigin.test.ts && bun test src/regions.apiorigin.override.test.ts"], description: "Sandbox API origins stay in the serving lane; explicit regional origins and peer derivation remain correct" },
  { id: "preview-revocation", tier: "offline", cwd: "apps/api", command: ["bun", "test", "src/sandboxProxy.revocation.test.ts"], description: "Gateway HTTP and WS reject revoked preview tokens even when host edges have no database access" },
  { id: "replication-health", tier: "offline", cwd: "apps/api", command: ["bun", "test", "src/replicationHealth.test.ts"], description: "Unknown positions, fresh keepalives with stalled flush, growing errors, idle streams and bounded failed scrapes" },
  { id: "replication-health-live", tier: "development", command: ["bun", "verify/replication-health-e2e.ts"], description: "Two disposable Development PostgreSQL clusters: real logical apply-error restart loop, 60-second progress stall and repair" },
  { id: "fleet-chaos", tier: "manual", command: ["bash", "verify/stability-e2e.sh"], description: "Host and control-plane restart recovery" },
  { id: "region-outage", tier: "manual", command: ["bash", "verify/region-outage-e2e.sh"], description: "A regional control plane keeps serving while the home region's database is unreachable" },
];

export const flows: Flow[] = [
  {
    id: "pr-benchmark-feedback",
    journey: "Tag a PR for full isolated-lane live and dynamic checks, then read source-bound correctness and regression evidence",
    surfaces: ["cli", "rest", "host"], suites: ["giga-harness", "eval-honesty"],
    edgeCases: ["forks and unadmitted events cannot receive execution credentials", "coordinator stop or exit stops its actual engine children and cancels only its queued runs; immutable claims prevent dependency-triggered owner re-entry", "unavailable manager state never cancels or dispatches owned work; operational ownership cannot change workload comparability", "merged PRs bind to their merge commit, not their former head", "every native and registered batch validates its observed runtime pin before fixtures and through recovery; explicit context avoids moving Production while unpinned runs retain parity protection", "wrong or shortened deployed source identity blocks before workloads", "duplicate events and label toggles retain the first attempt", "all eight native loads and every pinned dynamic case are required", "skipped, missing or failed correctness cannot earn a fast metric", "reference is committed before candidate submission; qualified timing pairs take both arms and sample counts from the same immutable decision, never a separate live capture", "partial or stale results never bless a new PR source", "live-only work cannot acquire benchmark credit after a label upgrade", "durable completion updates one source-specific comment without rerunning work", "compact chart-first comments show units, samples, correctness and regression independently; partial timing remains diagnostic and plot availability never changes native check verdicts", "missing timing values never become zero or an inferred reference", "a measured regression remains visible while its nonregression gate fails"],
    gap: "End-to-end execution needs the restricted bridge, real isolated-lane fixtures at the requested full SHA, and a qualified preregistered reference for benchmark credit. Offline guards do not certify live correctness or a performance win.",
  },
  {
      id: "load-correctness",
      journey: "Keep real user workflows and durable data correct while independent tenants generate mixed load",
      surfaces: ["rest", "host", "edge"], suites: ["giga-harness", "catalog-contract", "giga-load-nightly", "api-unit"],
      edgeCases: ["generator failed or never achieved offered load; every C2 stop and remote publication must be proved before eviction or resume, and an observed publication failure cannot regain eviction authority; observer clock steps invalidate the whole timing cohort without hiding wrong responses", "current nonempty capture acknowledgements survive later stop restamping; missing timestamps, stale captures and incomplete batches preserve every local snapshot copy", "numeric and form pressure inputs describe the same executed load", "nonfinite or boolean pressure cannot define an experiment", "replaying normalized payloads cannot change pressure tier or executable identity", "duplicate progress timestamps cannot prove achieved load", "discrete achieved-work counters reject boolean, fractional, negative and missing values without hiding measured zero", "final ownership requires native integer zero, not false or float zero", "sampler silence and missing repetitions", "wrong response or lost file bytes despite HTTP success", "preview replies bind to the intended app instance and fresh HTTP/WebSocket challenges", "generic echo servers, stale replies and marker substrings cannot prove preview correctness", "backward clock corrections preserve admission tokens and do not create negative refill debt", "malformed execution exits cannot receive correctness credit", "Docker journeys honor selected template minima and require successful exit plus expected output", "queued lifecycle requests whose response and cleanup reserve expires cannot consume the next healthy mutation grant", "atomic coordinator cancellation remains nonpassing incomplete after worker joins; observed byte/request/worker failures and admission deadlines retain failure precedence", "parallel creates atomically enforce each check's creation budget without consuming another check's allocation", "raw load, wait and burst creation recipes reserve before dispatch; an underfunded burst cannot shrink its offered workload", "partial lifecycle identities quarantine the fixture without abandoning committed cleanup", "named clones select historical bytes despite same-size parent divergence", "concurrent publication preserves pinned old descriptors and exposes only complete committed generations", "failed child jobs cannot replace the last good artifact with partial output", "stale acknowledged inputs and uncommitted output residue fail independent byte and inventory oracles", "multi-file checkpoint histories exclude later files and preserve divergent branches through restore and resume", "related recipes share owned fixture workers within the cumulative creation budget", "acknowledged deletion still requires inventory absence", "slow or throttled state probes are failures, not proven state loss", "read-only evidence viewing cannot schedule or erase runs", "evidence sources do not share credentials or run selections", "catalog definitions, unique check coverage, attempts and production smoke are not added together", "canonical journey definitions and recorder mappings cannot stand in for QA/live execution receipts", "missing or malformed registry exports remain unavailable", "duplicate receipts and stale queued passes cannot inflate coverage", "failed-response latency is not hidden by successful-only tails", "sparse percentile estimates and unavailable legacy measurements", "completion-window boundaries and independent valid timing denominators per response cohort; client waiting versus last-attempt latency; rate-limit exclusions count only consumed response/wait time through cancellation or expiry, never scheduled delays or another thread's backoff; consumed metadata429 responses close before an interruptible retry wait", "actual journey completion must fit the measured phase", "untimed or late successes cannot become passing stress checks or exported Giga receipts; benchmark lifecycle waits use monotonic retry-inclusive budgets and preserve parent cancellation without constraining independent clients; queued native families share the same monotonic stress-window end, never a refreshed wall-clock budget", "full-bank feature identity and explicit oracle outcomes must match pinned definitions", "oracle-verified checkpoint bytes are not HTTP success goodput", "successful recovery cannot backfill failed stress observations; refreshing a battery cannot erase its original unfinished disposition when a run finishes later", "generator and startup/stress worker termination must be proved before recovery", "late/in-flight recovery checks and zero continuous samples remain unproven", "saved stress/recovery intervals must be finite, consistent and nonoverlapping", "dormant window workflows require real stop confirmation before load and resume initiation after it", "edited scenarios and incompatible product/instrument/baseline identities cannot imply a regression win", "verified load-transfer bytes include only complete hashed roundtrips, not partial traffic or running-window rates", "skip-only checks and stale baselines", "client saturation is invalid measurement, not a platform error", "cleanup failed or cannot be verified", "bounded Future collection preserves all completed rows; worker aborts and lost completion handoffs cannot return partial success", "measured final native sandbox/snapshot residue stays FAIL when run summary acquisition is missing", "queued mutation requests cannot overtake earlier waiters; cancellation and expiry release unused slots without retries, deadline extensions or catch-up bursts", "saved continuous failures retain numeric gap, latency and channel coverage without exposing preview capability URLs, bodies or raw error text", "recorded dynamic oracle failures remain FAIL through interruption and missing or stale summaries; live progress cannot qualify passing bank, load, runtime, cleanup or optimization evidence", "a kernel-confirmed zombie or dead pre-stop process is state loss despite kill-zero success; unavailable or malformed process evidence remains incomplete rather than fabricated loss", "CP health round-trip includes network/API/DB time and is never exported as event-loop scheduling delay; old misnamed fields are unavailable rather than aliased", "W6 retains the worst socket and in-window client gap-start timestamp, including window edges and channel zero, without changing the 1000 ms budget or attributing a server cause", "rolling load counts, all-source counts and success latency tails use one coherent completion snapshot; half-open windows and out-of-order timestamps preserve every eligible observation"],
      gap: "Local HTTP/process/filesystem detection under independent API/disk pressure is not live Platinum lifecycle or fleet proof. Contradictory wall/attempt pairs remain unavailable, never zero-wait samples or percentile support; failed raw responses retain precedence. Each required case needs saved isolated-lane execution under all eight fixed loads; unsupported fixtures remain unproven.",
    },
  {
    id: "eval-honesty",
    journey: "Compare candidate and control without accepting incomplete, gamed or correctness-untested performance wins",
    surfaces: ["rest", "host"], suites: ["eval-honesty", "giga-harness", "native-http-calibration"],
    edgeCases: ["missing weighted workload cannot be renormalized away", "absent client samples cannot confirm host-only speedups", "duplicate or invalid observations do not become clean evidence", "A/A calibration must use complete same-build same-kernel cohorts", "replayed or scored source records cannot manufacture disjoint A/A controls", "ABBA/BAAB blocks share one trial and both positions precede a win", "client uncertainty resamples complete block pairs, not correlated requests", "a nonwinning scorecard cannot stop early as a win", "missing/error/mismatched correctness controls remain unproven", "candidate-only retry cannot overwrite the first correctness failure", "timing invalidity cannot hide an observed correctness failure", "malformed counts are not failure proof", "exclusive outputs and frozen calibration prevent stale-file or rescore laundering", "identical captured code/config cannot erase known correctness failures through a fresh trial or renamed candidate", "historical exam receipts keep their original semantics", "historical replay pairs sharing observations are not independent trials", "run-linked burst inference excludes foreign host timings and withholds single-burst confidence", "estimated variance cannot authorize online discovery", "missing/malformed dashboard receipts remain unavailable instead of passing", "feature browsing separates saved under-load results from feature checks without execution receipts", "new families and check categories remain discoverable instead of disappearing from feature groups", "exact-case links bypass the overview and narrow-screen summaries retain all counts", "missing cleanup scope or final ownership inventories cannot become empty proof", "later clean sweeps cannot erase earlier unqualified evidence or explicit per-case cleanup failure categories, even beside a contradictory pass status", "both pinned arms require final pending-operation and quarantine authority before scoring", "changed current case banks cannot erase saved historical IDs or failures", "sparse historical membership does not invent missing definitions, family attribution, oracle validity or passing credit", "conflicting membership authority, duplicate records and corrupt linked pins remain unavailable", "distinct stored runs for one load cannot inflate unique load/case/repetition coverage"],
    gap: "Offline falsification and historical replay are not fresh live noise calibration; independent same-build A/A receipts remain required. V7 withholds e-values because estimated variance is not a justified fixed Gaussian null bound. Record identities cannot prove unforgeable provenance or arbitrary serial independence. The external operator panel is not a Development dashboard recorder flow; exact graph legends/hover, missing versus measured zero, feature drill-down and narrow-screen bounds were manually exercised with labelled local synthetic data, but it has no permanent browser suite.",
  },
  {
    id: "ci-ephemeral-jobs",
    journey: "Run a CI job from a shared image and reclaim its sandbox on completion, failure, cancellation or controller restart",
    surfaces: ["rest", "sdk-ts", "host"], suites: ["ci-lifecycle", "ci-lifecycle-live", "ci-expiry", "api-unit", "api-integration"],
    edgeCases: ["unlabelled and draft PRs allocate nothing", "ready-for-test admits an existing head", "unadmitted opening events cannot cancel admitted checks", "label removal and draft conversion cancel active checks", "re-adding the label retries the same SHA", "unrelated labels do not restart checks", "PR results are advisory; deployment tests remain mandatory", "create committed but its response was lost", "failed boot after idempotency key eviction", "definite admission refusal must not allocate during cleanup", "PR closed or superseded", "controller SIGTERM and SIGKILL", "delete retries exhausted must keep a red status and durable retry record", "ordinary sandboxes retain their backup default; CI disables periodic backups explicitly", "promotion leaves capacity for the deployment it waits for", "fresh job services and a clean checkout inside a shared guest", "every integration file receives a fresh migrated database under its worker lease", "invalid slot ownership or clone failure starts no test and releases its lease"],
    gap: "Public DELETE acknowledges a tombstone and queued host command, not physical teardown. Operator readback must prove deleted state, completed host deletion and absence of VM disks/processes/mounts. A permanently lost controller disk needs operator recovery; the 15-minute idle stop bounds compute but does not erase storage.",
  },
  {
    id: "auth-session",
    journey: "Sign up, verify, sign in, recover a password, and sign out",
    surfaces: ["rest", "web"], suites: ["api-unit", "api-integration", "web-contract"],
    edgeCases: ["closed or allowlisted signup", "invalid and expired verification token", "expired or revoked session", "rate limiting", "OAuth callback rejection"],
    recorder: dashboard("Account"), gap: "Recorder covers sign-in and account visibility; email delivery and OAuth require dedicated fixtures.",
  },
  {
    id: "cli-auth",
    journey: "Authorize the CLI in a browser and persist a scoped API key",
    surfaces: ["rest", "web", "cli"], suites: ["api-unit", "cli"],
    edgeCases: ["nonce mismatch", "loopback port race", "browser closed", "key mint failure", "revoked key"],
    recorder: [{ action: "goto", path: "/cli-auth", caption: "open CLI authorization" }, { action: "expect", selector: "body", caption: "authorization result visible" }],
    gap: "No automated loopback callback fixture yet.",
  },
  {
    id: "organizations",
    journey: "Create, switch, leave, and delete an organization",
    surfaces: ["rest", "web", "cli"], suites: ["api-unit", "api-integration"],
    edgeCases: ["last owner cannot leave", "concurrent owner removal", "active organization deletion", "tombstoned organization", "session cache lag"],
    recorder: dashboard("Organization"),
  },
  {
    id: "members-invites",
    journey: "Invite, accept, decline, role-change, and remove organization members",
    surfaces: ["rest", "web"], suites: ["api-unit", "api-integration"],
    edgeCases: ["expired invite", "concurrent accept and revoke", "duplicate invite", "zero-owner race", "removed member session revocation"],
    recorder: dashboard("Organization"), gap: "Email deep-link delivery is not exercised.",
  },
  {
    id: "api-keys",
    journey: "Create, scope, reveal once, use, and revoke an API key",
    surfaces: ["rest", "web", "cli"], suites: ["api-unit", "api-integration", "cli", "client-surface-live"],
    edgeCases: ["scope escalation", "sandbox subtree escape", "encoded path bypass", "revocation propagation", "secret absent from logs"],
    recorder: dashboard("API Keys"),
  },
  {
    id: "sandbox-create",
    journey: "Create a sandbox from a ready template and wait until usable",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "api-integration", "api-origin", "sdk-ts", "sdk-py", "mcp", "rest-live", "client-surface-live"],
    edgeCases: ["idempotent retry", "name collision", "no capacity", "unhealthy host", "template not ready", "agent false-ready", "caller cancellation", "partial side effects", "returned API origin must not send Development or Staging credentials to Production"],
    recorder: dashboard("Sandboxes"),
  },
  {
    id: "sandbox-inline-image",
    journey: "Build a missing image template and create a sandbox from it",
    surfaces: ["rest", "sdk-ts", "sdk-py", "cli", "host"], suites: ["api-unit", "api-integration", "rest-live"],
    edgeCases: ["concurrent identical image builds", "failed build retry", "client disconnect", "build timeout", "unsupported image"],
  },
  {
    id: "region-serves-itself",
    journey: "A second region serves its own traffic, with one endpoint over the whole fleet",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "api-integration", "template-prepare", "regional-discovery", "regional-clients", "sdk-ts", "sdk-py", "cli", "mcp", "replication-health", "replication-health-live", "region-live"],
    edgeCases: [
      "an image the region has never seen must build there",
      "a template whose chunks live elsewhere is refused with the reason, or booted because it was replicated — never placed and then failed at materialize",
      "preparation checks the target region's residency, never a home-region ready row",
      "foreign, deleted, inaccessible global templates and revoked regional grants cannot enqueue or inherit readiness",
      "queued, copying, cooling-down and unavailable image preparation never certify ready or create a VM",
      "concurrent control planes share one copy claim; delayed attempts cannot overwrite progress, failure, or readiness",
      "?regions=all merges every region and NAMES any that did not answer",
      "enabled organizations see unified default lists; EU-only lists make no peer request",
      "global offsets apply once after merge; local Date rows and peer JSON rows share chronological ordering",
      "ungranted builds fail before side effects; foreign creates forward once; EU image-cache names remain unchanged",
      "a sandbox in another region is still actionable from this endpoint (WebSocket upgrades are not)",
      "a missing local row is discovered by authenticated read before exactly one mutation; hostless local rows stay local",
      "gzip and Brotli JSON, errors and binary responses survive both regional forwarding paths without double decompression",
      "cross-tenant or revoked credentials never inherit a cached ownership verdict",
      "peer timeout, redirect, mismatched identity and ambiguous ownership fail closed without forwarding a mutation",
      "a live replication worker or fresh keepalive cannot mask null positions, stalled confirmed flush or rising apply/sync errors",
      "an idle caught-up publisher does not falsely report a progress stall; historical errors remain visible after repair",
    ],
    recorder: [...dashboard("Sandboxes"), { action: "click", selector: "button:has-text('New sandbox')", caption: "open the existing create drawer" }, { action: "expect", selector: "[aria-label='Sandbox region']", caption: "enabled multi-region organization sees the region selector" }],
    gap: "Live cross-region proof requires separate regional databases, configured api_origin values and PT_REGIONAL_API=1; Development currently has one regional store. The region-selector recorder needs a multi-region QA fixture; browser terminal reconnect still lacks a live assertion.",
  },
  {
    id: "region-survives-home-outage",
    journey: "A region keeps serving while the home region's database is unreachable",
    surfaces: ["rest", "host"], suites: ["api-unit", "api-integration", "replication-health", "replication-health-live", "region-outage"],
    edgeCases: [
      "the sandbox path keeps its own latency — audit commits locally and ships later",
      "a call that must reach the home region fails fast and is kept, not lost",
      "/metrics still answers, so monitoring does not go blind during the outage",
      "an unreachable publisher reports unknown lag and unhealthy replication instead of reusing a healthy scrape",
      "both outboxes drain and the breaker closes when the link returns",
    ],
  },
  {
    id: "worker-deploy",
    journey: "Upload a Worker version without activating it, or explicitly move its active pointer",
    surfaces: ["cli", "rest"], suites: ["cli", "api-unit", "api-integration", "giga-harness"],
    edgeCases: ["fresh and existing Worker upload-only deploy preserves the active pointer", "Unicode module bytes survive upload", "celld upload-only refusal precedes credential minting or process spawn", "native multi-page Worker/version lists retain every expected row and beyond-first-page active marking", "timestamp ties keep stable ordering; ghost and foreign-org rows are excluded", "public Worker inventory counts every undeleted association across runtimes/states; member identities and DELETE guards exclude foreign/deleted rows without treating create validation as a DB constraint", "pointer/index reads stay bounded", "later-page source failure cannot return or cache a partial list; recovery returns the complete inventory", "denied object reads and corrupt JSON never become absent Workers, inactive versions or replaceable immutable manifests", "observed A/B upload, activation, signed byte verification and deletion remain correct under declared load", "lost acknowledgements require final-write barriers; cancellation never erases known wrong bytes", "storage origins never receive the API bearer credential"],
    gap: "Local CLI and private PostgreSQL/MinIO HTTP fixtures do not prove a live celld rollout; registered workers.lifecycle_under_load requires an explicitly selected live load cohort. MCP has no Worker deployment tool.",
  },
  {
    id: "worker-storage",
    journey: "Write, read, range, list and delete an owned Worker's objects",
    surfaces: ["rest"], suites: ["api-unit", "api-integration"],
    edgeCases: ["opaque owned keys may contain orgs/ and XML characters", "list keys and common prefixes retain exact Unicode", "foreign keys and untranslated namespaces fail closed", "successful deletion does not return a false 502 after committing", "other org and Worker objects survive cleanup", "concurrent 256 KiB writes retain exact HEAD, full GET and range bytes", "conditional creates elect one winner without overwriting its bytes", "protocol gzip is decoded before namespace rewriting; corrupt, unsupported and oversized decoded XML fails closed", "revoked or expired credentials cannot read, write or delete", "streamed competing conditional uploads retain valid refusals and exact winner bytes without mutation retries or whole-body buffering"],
    gap: "Private PostgreSQL/MinIO and real Hono HTTP prove the local storage path, not Production R2/TLS or a live celld fleet.",
  },
  {
        id: "sandbox-lifecycle",
        journey: "Inspect, rename, stop, start, pause, resume, resize, and delete a sandbox",
        surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "api-integration", "lifecycle-races", "host-command-claims", "host-reliability", "sdk-ts", "sdk-py", "cli", "mcp", "rest-live", "deep-live"],
        edgeCases: ["repeated transition", "transition race", "committed readiness notification during an in-flight state read, including the same wall-clock tick, cannot strand the caller until its unchanged deadline", "list rows and total share a snapshot during concurrent insert/delete; tied child pages retain every row across state-only updates", "regional prefix merging preserves PostgreSQL microseconds across state and metadata writes", "flat, paginated and child lists never expose environment values", "unstarted re-placement cannot stop a healthy same-IP neighbour", "duplicate-IP participants rechecked under locks", "host loss", "failed resize rollback", "delete with live children", "physical teardown lag", "idle auto-stop", "cold-boot parser refuses execution when root isolation setup fails", "overlapping host polls skip locked archive rows without exceeding the cap or crossing an unfinished sandbox delete fence", "equal command timestamps use ID order; a former-host delete cannot fence current-host work or host-wide CAS collection", "a resident start spends its caller-capped admission budget once when the relocation anti-flap guard keeps it on its source; refusal returns a retryable stopped sandbox without extra host capacity or commands", "a changed resident-start waiter list cannot reuse an earlier exclusion-sensitive load count; one free slot admits one concurrent caller without counting queued requests as active starts or leaking host capacity", "backward wall-clock corrections do not extend a resident-start caller budget and forward corrections do not reject a queued request before its slot becomes available"],
        recorder: dashboard("Sandboxes"),
        gap: "host-command-claims proves native queued-command handoff, not host execution, guest transition completion or live fleet behavior.",
      },
  {
    id: "sandbox-env-update",
    journey: "Update a sandbox's persisted environment through REST or the TypeScript SDK",
    surfaces: ["rest", "sdk-ts"], suites: ["sandbox-env", "sdk-ts"],
    edgeCases: ["null removes a key", "omitted keys survive rotation", "concurrent disjoint additions and removals survive", "concurrent merged byte ceiling", "Linux per-string byte boundary on create and patch", "deletion while the request body is pending", "response never returns values", "invalid body or oversized merged result", "Cell-managed storage cannot be overridden"],
    gap: "Concurrent persisted updates are covered by real-Postgres route regressions; cold-boot application still lacks a live regression. Python, CLI, MCP and web have no dedicated env-update method.",
  },
  {
    id: "exec-code-terminal",
    journey: "Execute commands, run language snippets, and use an interactive terminal",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "sdk-ts", "sdk-py", "cli", "mcp", "guest-process", "rest-live", "client-surface-live", "giga-harness"],
    edgeCases: ["timeout", "cancellation", "output truncation", "binary output", "descendant process cleanup", "detached process", "terminal reconnect", "shell missing", "boolean or float exit fields cannot impersonate native integer results", "raw CLI API stdin, file and literal bodies preserve Unicode and JSON string/null bytes", "stdin read failure sends no empty request", "LF, CRLF, CR and split CRLF preserve binary SSE output and terminal events without reconnecting", "concurrent guest log polls cannot certify unread final bytes as drained after exit, signal or timeout; capped pages retain bytes and direct children are reaped"],
    recorder: dashboard("Sandboxes"), gap: "Interactive PTY resize and reconnect lack a browser assertion. Local HTTP SDK and Linux framed-handler/real-child proof do not certify a live VM or fleet.",
  },
  {
    id: "files",
    journey: "Read, write, list, stat, search, replace, watch, and delete guest files",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "sdk-ts", "sdk-py", "mcp", "rest-live", "deep-live", "client-surface-live", "giga-harness", "giga-durability-live"],
    edgeCases: ["path traversal", "missing path", "binary encoding", "range bounds", "write-size limit", "UTF-8 boundary", "watch reconnect", "critical-path deletion", "byte/mode/link preservation under load", "file reads immediately honor state and tombstone changes; session-admin and host credentials remain tenant-scoped", "independent range-response mode and optional length validation", "fork and snapshot generation isolation", "same-size historical snapshot bytes differ from the live parent head", "logical sparse holes and EOF survive lifecycle", "fsynced atomic replacement and nested-directory rename", "deletion retention, same-path recreation and snapshot rollback", "failed comparisons cannot inflate verified bytes or checkpoint counts", "concurrent API readers cannot observe empty/partial/mixed replacement bodies", "single-pattern reads or absent request overlap cannot prove atomic visibility", "lost write acknowledgements and transport timeouts are not silently replayed or called corruption", "distinct final bytes and metadata survive after all concurrent workers join and across stop/start"],
    recorder: dashboard("Sandboxes"),
  },
  {
    id: "snapshots-forks",
    journey: "Snapshot, restore, clone, fork, and remove snapshots",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "host"], suites: ["api-unit", "api-integration", "rest-live", "deep-live", "giga-harness"],
    edgeCases: ["snapshot lock contention", "restore race", "name collision", "fork cleanup after failure", "partial committed fork identity", "same-size historical clone selection and bidirectional post-clone writes", "acknowledged snapshot deletion with remaining inventory", "parent delete refusal", "secret inheritance", "crash consistency", "fixed fork batch needs its entire check/run budget before dispatch", "offline snapshot/clone/restore fixtures preserve relative and dangling symlinks", "offline deletion reclaims owned files without following external links; already-removed backing roots are idempotent and real errors retain ownership"],
    recorder: dashboard("Sandboxes"), gap: "Secret inheritance behavior needs an explicit cross-surface contract.",
  },
  {
    id: "backup-archive-migrate",
    journey: "Back up, archive, unarchive, restore, and migrate a sandbox",
    surfaces: ["rest", "sdk-ts", "sdk-py", "cli", "host"], suites: ["api-unit", "api-integration", "lifecycle-races", "host-command-claims", "host-reliability", "reliability-live", "archive-generation-live", "deep-live", "fleet-chaos"],
    edgeCases: ["S3 HTML 408 during multipart initiation", "snapshot warming preserves sparse extents and cold-page residency when the controlled memory-admission input forbids readahead", "fresh deadline after initiation timeout", "permanent S3 authorization failure", "cancellation during retry backoff", "cancelled snapshot uploads abandon queued cache primers within the existing bound, join active writers, and publish no manifest", "retry budget exhaustion", "prefetch pauses before reclaim and resumes without false warmed acknowledgement", "archive redelivery", "archive claim and command commit atomically", "old archive success cannot settle a newer capture", "late archive completion cannot clobber running state or placement", "frozen corrupt capture refuses upload", "host loss", "cold target", "policy replay", "long-running 202 response", "root parser never runs after isolation setup failure", "a completed repair preserves its original exit outcome without executing twice", "ordinary and archived-policy tombstones expire after 30 days; recoverable system destruction is held until 90 days, never extended by a pending backup alone", "purging an expired parent nulls only parent_id on live and younger tombstoned children; every other stored field and their objects survive", "archive_s3_bucket, backup_s3_bucket and snap_refs_bucket keep identical keys in distinct buckets separate; legacy null uses the own bucket and unconfigured buckets are left intact", "per-sandbox manifests, sidecar and immutable resume-v2.json descriptor are disposed together, never their shared CAS chunks", "native asynchronous deletes must settle before final full-GET byte, length, SHA256 and absence oracles; a returned purge count proves no object deletion", "concurrent compare-and-swap metadata writes retain separate database readbacks, and surviving manifests still reconstruct the exact shared chunk bytes", "retention cutoffs are strict at native PostgreSQL microsecond precision for ordinary, archived-error and complete/incomplete-generation tombstones", "restored rows keep their independently clock-predicted billing floor and immutable tombstone history through a purge", "locked oldest archive rows preserve the per-host cap under overlapping polls; backup completion releases delete before post-delete work", "tied backup/delete/stop commands preserve ID order across a sandbox move without blocking host-wide CAS collection"],
    gap: "host-command-claims proves native queue handoff, not guest archive execution. reliability-live proves real Development object storage and checksum recovery; injected provider outages and corrupt-image refusal belong to Linux host suites, not shared-fleet disruption. api-integration proves retention, child preservation and immutable bucket-qualified deletion history; api-unit proves bucket grouping. Neither certifies object disposal. Retained private Linux PostgreSQL/MinIO receipts prove scoped object bytes and settled cleanup, not live guest resume or fleet behavior. Development aged-tombstone and physical-disposal fixtures remain unavailable.",
  },
  {
    id: "templates",
    journey: "Build, derive, inspect, cancel, qualify, prepare by region, and delete templates",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "host"], suites: ["api-unit", "api-integration", "template-prepare", "host-reliability", "reliability-live", "build-cap-live", "sdk-ts", "sdk-py", "rest-live"],
    edgeCases: ["name collision", "cancel race", "host cordoned mid-build", "build fencing", "oversized context", "rootfs exceeds org size cap without retry", "ENOSPC hidden behind a long Podman RUN wrapper", "global scope", "delete while in use", "exact target-region readiness without VM creation", "foreign/deleted template concealment", "revoked regional access", "copy deduplication and failure cooldown", "filesystem parser refuses unavailable root isolation instead of falling back unjailed"],
    recorder: dashboard("Templates"),
    gap: "Regional preparation is REST-only. template-prepare proves real HTTP forwarding and isolated regional SQL stores with fixture object storage; live cross-region proof shares the region-serves-itself prerequisites, not the Templates dashboard recorder.",
  },
  {
    id: "volumes",
    journey: "Create, attach, persist, detach, and delete a volume",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "host"], suites: ["api-unit", "api-integration", "host-reliability", "rest-live", "client-surface-live"],
    edgeCases: ["feature disabled", "cross-organization access", "double attach", "delete while attached", "host mismatch", "CP/host storage namespace mismatch", "empty image belongs to previous namespace", "sandbox teardown", "held hard-linked SQLite inode cannot be replaced", "incomplete holder inventory preserves database and sidecars without acknowledging changes", "stalled irrelevant descriptor payloads cannot hang synchronization", "healthy retry applies after held inventory and leaves no staging residue", "same-size preserved-mtime guest edits survive incoming puts and removals", "debounced and in-flight snapshots fence incoming stream placement", "edits published during ownership RPC retain their own handoff base", "linked-commit relabels cannot expose guest bytes as a remote version", "first index with partial dirty coverage retains every untouched path", "real image mutation, delta and full rebuild preserve sparse bytes, metadata, symlinks and version ownership"],
    recorder: dashboard("Volumes"), gap: "The dashboard surface is feature-gated; live gateway and guest-mount proof requires the QA volume entitlement.",
  },
  {
    id: "network-egress",
    journey: "Set and update allow, deny, proxy, and secret-transform egress rules",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "api-integration", "mcp", "deep-live", "secrets-live", "client-surface-live"],
    edgeCases: ["invalid CIDR", "DNS rebinding", "SNI mismatch", "update race", "host timeout", "migration replay", "stale nftables rule", "bounded host metadata preserves domain-policy acceptance and fail-closed refusal without leaked capacity; a legacy host still accepts unrequested-policy creation"],
    recorder: dashboard("Sandboxes"),
  },
  {
      id: "previews",
      journey: "Expose a port publicly or privately, browse it, revoke it, and auto-resume",
      surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "edge", "host"], suites: ["api-unit", "edge", "proxy-streams", "preview-revocation", "sdk-ts", "sdk-py", "cli", "mcp", "rest-live", "client-surface-live"],
      edgeCases: ["expired token", "revoked generation", "individual token revoked with database-isolated edge", "revocation catalogue unavailable", "token carrier conflict", "subresource authentication", "WebSocket authentication", "stopped sandbox wake", "wrong region", "late body failures close write-blocked downstream connections, not only release transport admission", "healthy slow buffered downloads retain the long drain timeout", "failure and cancellation release resources and restore timeouts exactly once", "a stalled-reader observation starts after first response bytes rather than request dispatch; deliberately delayed greedy buffering still violates the unchanged producer bound"],
      recorder: dashboard("Sandboxes"), gap: "Private preview subresources and WebSockets are a known unimplemented cookie flow.",
    },
  {
    id: "secrets",
    journey: "Create, rotate, bind, project, unbind, and delete organization secrets",
    surfaces: ["rest", "web", "sdk-ts", "sdk-py", "cli", "mcp", "host"], suites: ["api-unit", "api-integration", "sdk-ts", "sdk-py", "cli", "mcp", "secrets-live", "client-surface-live"],
    edgeCases: ["plaintext in argv", "plaintext in response or logs", "version race", "binding allowlist", "lease expiry", "sandbox deletion", "cross-org access"],
    recorder: dashboard("Secrets"),
  },
  {
    id: "webhooks-audit",
    journey: "Subscribe to lifecycle events, retry deliveries, and inspect the audit trail",
    surfaces: ["rest", "web", "cli"], suites: ["api-unit", "api-integration", "rest-live", "client-surface-live"],
    edgeCases: ["bad signature", "duplicate delivery", "retry exhaustion", "disabled endpoint", "SSRF destination", "pagination", "sensitive-field redaction"],
    recorder: dashboard("Webhooks"),
  },
  {
    id: "billing",
    journey: "Inspect usage and credits, set spend limits, pay, refund, and auto-top-up",
    surfaces: ["rest", "web", "cli"], suites: ["api-unit", "api-integration", "cli"],
    edgeCases: ["zero limit", "concurrent top-up", "duplicate webhook", "negative credits", "refund and dispute", "probation", "hard-limit race", "scoped settlement ignores and preserves fleet rotation cursor"],
    recorder: dashboard("Billing"), gap: "Recorder is read-only; payment provider mutation needs fixtures. Local native cutover and fixture-isolation proof does not certify live charging.",
  },
  {
    id: "apps-git",
    journey: "Connect Git, deploy, inspect, update, and remove an app",
    surfaces: ["rest", "web", "cli"], suites: ["api-unit", "api-integration"],
    edgeCases: ["feature disabled", "installation revoked", "cross-org repository", "deployment failure", "duplicate webhook", "secret redaction"],
    recorder: dashboard("Apps"), gap: "No live Git-provider fixture exists.",
  },
  {
    id: "mcp-agent",
    journey: "Connect an MCP client and safely operate a default or selected sandbox",
    surfaces: ["rest", "mcp", "sdk-ts", "cli"], suites: ["mcp", "sdk-ts", "client-surface-live"],
    edgeCases: ["permission omitted", "sandbox confinement", "cancelled create", "default-sandbox single flight", "tool output bound", "path guard", "secret disclosure"],
  },
  {
    id: "compatibility",
    journey: "Run supported E2B and Daytona client lifecycles",
    surfaces: ["rest", "sdk-ts", "host"], suites: ["api-unit", "api-integration", "compat-live"],
    edgeCases: ["unsupported operation returns typed 501", "pagination drift", "timer conversion", "invalid mount", "binary file", "preview lifecycle"],
  },
  {
    id: "admin-fleet",
    journey: "Inspect hosts, cordon, drain, migrate, recover, and audit operator actions",
    surfaces: ["rest", "web", "host"], suites: ["api-unit", "api-integration", "admin-regions", "host-reliability", "fleet-chaos"],
    edgeCases: ["internal datacenters grouped within public regions", "regional capacity totals and per-host memory gates", "historical rejections do not imply current capacity exhaustion", "bounded rejection counts show a lower bound", "per-host CPU/RAM allowance respects reserves and health", "rejections retain RAM counters after recovery", "snapshot chunks fetched only at the selected resume host", "idle warm snapshots expire without deprecating templates", "live sandboxes retain warm snapshots", "local orphan GC starts before emergency disk pressure", "warm snapshots appear in storage categories", "quarantined regional host visibility", "peer outage names incomplete inventory and capacity", "EU host action stays local", "foreign host mutation forwards once", "US opt-in preserves EU default and unrelated quotas", "stale heartbeat", "cordoned build host", "drain cancellation", "host reset", "duplicate guest IP", "all-guests-dead circuit breaker", "operator scope"],
    recorder: [{ action: "goto", path: "/_admin#overview", caption: "open all-region capacity overview" }, { action: "expect", selector: "section[aria-label^='Datacenter']", caption: "datacenter capacity and host utilization visible" }, { action: "expect", selector: "[aria-label='Placement rejection history']", caption: "historical rejections remain distinct from current allocation headroom" }, { action: "goto", path: "/_admin#fleet/hosts", caption: "open regional fleet administration" }, { action: "expect", selector: "section[aria-label^='Datacenter']", caption: "fleet grouped by datacenter with capacity totals" }, { action: "goto", path: "/_admin#orgs/flags", caption: "inspect organization region access" }, { action: "expect", selector: "[aria-label^='Region access for']", caption: "EU default and opt-in region controls visible" }],
    gap: "Recorder must use a dedicated admin fixture and remain read-only. Multi-region live capacity needs separate regional stores; Development has one. Storage category bytes are logical; warm snapshots must appear after a host heartbeat, and only filesystem totals prove physical reclamation.",
  },
  {
    id: "admin-user-agent-observability",
    journey: "Browse complete raw User-Agent observations in admin and optionally filter email-like contact text",
    surfaces: ["rest", "web"], suites: ["admin-user-agents", "admin-user-agents-db", "web-contract"],
    edgeCases: ["anonymous and organization/machine roles cannot read raw headers", "headers without email remain visible by default", "email-like text is not verified account identity", "long and case-distinct opaque headers", "counts beyond JavaScript safe integer precision", "literal wildcard and regex-like search text", "tied timestamps and the final pagination boundary", "filter changes invalidate stale responses", "clipboard failure retains selectable complete text", "mobile and light theme"],
    recorder: [{ action: "goto", path: "/admin#observability/user-agents", caption: "open User-Agent observations" }, { action: "fill", selector: "input[type='search']", value: "AdminUserAgent", caption: "search the dedicated header fixtures" }, { action: "click", selector: "button:has-text('Search')", caption: "apply literal header search" }, { action: "expect", selector: "[aria-label='User-Agent headers table']", caption: "complete fixture headers and counts visible" }, { action: "click", selector: "text=Only headers containing email-like text", caption: "optionally filter contact-bearing headers" }, { action: "expect", selector: "#user-agents-email-hint", caption: "contact text remains self-reported, not account identity" }],
    gap: "Recorder requires a dedicated platform-admin session, synthetic AdminUserAgent header fixtures, and the Development QA/bypass credentials. No personal-profile fallback or private account-email discovery is permitted.",
  },
  {
    id: "docs-status-landing",
    journey: "Browse landing, docs, status and agent discovery, read the mandatory configured-operator-email policy, and retain raw client identifiers",
    surfaces: ["web", "rest"], suites: ["web-contract", "api-unit", "user-agents", "user-agents-db"],
    edgeCases: ["API unavailable at build", "same-origin rewrite", "Next-owned API routes are observed by web, not mistaken for control-plane rewrites", "mobile viewport", "light and dark theme", "404 metadata", "agent discovery negotiation", "operator email is client configuration, not verified account identity", "long and case-distinct raw User-Agent values", "database outage and bounded collector memory", "observations arriving during a flush", "web repeats coalesced without email parsing"],
    recorder: [{ action: "goto", path: "/", caption: "open Platinum" }, { action: "expect", selector: "main", caption: "landing visible" }, { action: "goto", path: "/automation.md", caption: "read automation identification policy" }, { action: "expect", selector: "body:has-text('User-Agent')", caption: "configured operator email requirement visible" }, { action: "goto", path: "/docs", caption: "open documentation" }, { action: "expect", selector: "body", caption: "documentation visible" }],
    gap: "Fresh-Claude verification must use a plain homepage-loading task without supplying an email, a policy-compliance prompt, or a User-Agent override. Compliance is nondeterministic; missing configured contact is not evidence of account-email disclosure. Collector durability is best-effort across crashes and database outages. Accessibility and cross-browser visual baselines are not implemented.",
  },
];

function dashboard(tab: string): RecorderStep[] {
  return [
    { action: "login", caption: "sign in" },
    { action: "click", selector: `text=${tab}`, caption: `open ${tab}` },
    { action: "expect", selector: `h1:has-text(\"${tab}\")`, caption: `${tab} visible` },
  ];
}

function fail(message: string): never {
  console.error(`flow contract: ${message}`);
  process.exit(1);
}

async function validate() {
  const suiteIds = new Set(suites.map((suite) => suite.id));
  const flowIds = new Set<string>();
  const errors: string[] = [];

  for (const flow of flows) {
    if (flowIds.has(flow.id)) errors.push(`duplicate flow id: ${flow.id}`);
    flowIds.add(flow.id);
    if (flow.surfaces.length === 0) errors.push(`${flow.id}: no surfaces`);
    if (flow.suites.length === 0) errors.push(`${flow.id}: no proving suites`);
    if (flow.edgeCases.length < 3) errors.push(`${flow.id}: fewer than three edge cases`);
    for (const suite of flow.suites) if (!suiteIds.has(suite)) errors.push(`${flow.id}: unknown suite ${suite}`);
    if (flow.surfaces.includes("web") && !flow.recorder) errors.push(`${flow.id}: web flow has no recorder map`);
    if (flow.gap && !flow.gap.endsWith(".")) errors.push(`${flow.id}: gap must be a sentence`);
  }

  for (const suite of suites) {
    if (suite.id === "flow-contract") continue;
    const cwd = suite.cwd ? `${import.meta.dir}/../${suite.cwd}` : `${import.meta.dir}/..`;
    if (!existsSync(cwd)) errors.push(`${suite.id}: cwd does not exist: ${suite.cwd ?? "."}`);
  }

  try {
    validateCatalog(loadCatalog().catalog, suites, flows);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (errors.length) fail(errors.join("\n"));
  const gaps = flows.filter((flow) => flow.gap).length;
  console.log(`flow contract: ${flows.length} journeys, ${suites.length} suites, ${gaps} explicit gaps`);
}

function inventory() {
  return {
    schema_version: 1,
    availability: "available",
    source: {
      path: "tests/test.ts",
      sha256: createHash("sha256").update(readFileSync(import.meta.path)).digest("hex"),
    },
    scope: "Canonical product journey and suite definitions, not live certification. Recorder availability means a mapping exists, not that a recording or execution was observed.",
    rows: flows.map((flow) => ({
      id: flow.id,
      journey: flow.journey,
      surfaces: flow.surfaces,
      suites: flow.suites,
      edge_cases: flow.edgeCases,
      gap: flow.gap ?? null,
      recorder_available: flow.recorder !== undefined,
      recorder_steps: flow.recorder ?? [],
      status: "UNPROVEN",
      evidence: {
        availability: "unavailable",
        reason: "Definition only; this export does not load QA/live execution receipts.",
      },
    })),
    suites: suites.map((suite) => ({
      id: suite.id,
      tier: suite.tier,
      description: suite.description,
      command: suite.command,
      cwd: suite.cwd ?? null,
    })),
  };
}

function list(surface?: string) {
  if (surface && !["all", ...new Set(flows.flatMap((flow) => flow.surfaces))].includes(surface)) {
    fail(`unknown surface ${surface}`);
  }
  const selected = !surface || surface === "all" ? flows : flows.filter((flow) => flow.surfaces.includes(surface as Surface));
  for (const flow of selected) {
    console.log(`${flow.id.padEnd(25)} ${flow.journey}`);
    console.log(`  surfaces: ${flow.surfaces.join(", ")} | suites: ${flow.suites.join(", ")}`);
    if (flow.gap) console.log(`  GAP: ${flow.gap}`);
  }
}

async function run(ids: string[]) {
  let selected: Suite[];
  try {
    const selection = parseSelection("run", ids);
    if (selection.profile) {
      const { catalog, catalog_sha256 } = loadCatalog();
      const plan = resolveCatalog(catalog, suites, flows, selection.featureIds, selection.additionalTiers, catalog_sha256);
      console.log(JSON.stringify(plan, null, 2));
      selected = plan.selected_suite_refs.map((id) => suites.find((suite) => suite.id === id)!);
    } else {
      selected = selection.suiteIds[0] === "offline"
        ? suites.filter((suite) => suite.tier === "offline" && suite.id !== "flow-contract")
        : selection.suiteIds.map((id) => suites.find((suite) => suite.id === id) ?? fail(`unknown suite ${id}`));
    }
    assertSuiteSafety(selected, process.env);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  for (const suite of selected) {
    console.log(`\n==> ${suite.id}: ${suite.description}`);
    const proc = Bun.spawn(suite.command, {
      cwd: suite.cwd ? `${import.meta.dir}/../${suite.cwd}` : `${import.meta.dir}/..`,
      env: { ...process.env, PT_API_URL: process.env.PT_API_URL },
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const code = await proc.exited;
    if (code !== 0) fail(`${suite.id} exited ${code}`);
  }
}

function recorder(id: string) {
  const flow = flows.find((candidate) => candidate.id === id) ?? fail(`unknown flow ${id}`);
  if (!flow.recorder) fail(`${id} is not a browser flow`);
  const steps = JSON.stringify(flow.recorder);
  process.stdout.write(`// Generated from tests/test.ts. Drive only Platinum Development.\n`);
  process.stdout.write(`export default async function run({ page, log }) {\n`);
  process.stdout.write(`  const steps = ${steps};\n`);
  process.stdout.write(`  for (const step of steps) {\n`);
  process.stdout.write(`    log(step.caption);\n`);
  process.stdout.write(`    if (step.action === "login") { await page.goto(process.env.DASH_URL + "/dashboard"); await page.waitForSelector('input[placeholder="you@example.com"]', { timeout: 20000 }); await page.fill('input[placeholder="you@example.com"]', process.env.QA_USER); await page.fill('input[type="password"]', process.env.QA_PASS); await page.click('button.btn-platinum'); await page.waitForSelector('text=Templates', { timeout: 30000 }); }\n`);
  process.stdout.write(`    if (step.action === "goto") await page.goto(process.env.DASH_URL + step.path);\n`);
  process.stdout.write(`    if (step.action === "click") { await page.waitForSelector(step.selector, { state: "visible", timeout: 30000 }); await page.click(step.selector); }\n`);
  process.stdout.write(`    if (step.action === "expect") { await page.waitForSelector(step.selector, { state: "visible", timeout: 30000 }); await page.waitForTimeout(1200); }\n`);
  process.stdout.write(`  }\n}\n`);
}

if (import.meta.main) {
  const [command = "validate", ...args] = process.argv.slice(2);
  if (command === "validate") await validate();
  else if (command === "list") list(args[0]);
  else if (command === "inventory") console.log(JSON.stringify(inventory(), null, 2));
  else if (command === "plan") {
    try {
      const selection = parseSelection("plan", args);
      const { catalog, catalog_sha256 } = loadCatalog();
      console.log(JSON.stringify(resolveCatalog(catalog, suites, flows, selection.featureIds, selection.additionalTiers, catalog_sha256), null, 2));
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  else if (command === "run") await run(args);
  else if (command === "recorder") recorder(args[0] ?? fail("recorder requires a flow id"));
  else fail(`unknown command ${command}`);
}
