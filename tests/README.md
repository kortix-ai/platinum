# Platinum user-flow contract

`tests/test.ts` maps every primary platform journey to its user surfaces,
proving suites, recorder actions, edge cases, and known gaps.

The map complements focused tests. It does not combine hundreds of isolated
tests into one process. Bun module mocks leak across files, PostgreSQL tests
need a migrated database, and host tests need Linux capabilities.

## Philosophy

1. Describe behavior as a user journey, not as a route inventory.
   Assert executed outcomes and boundaries, not source fragments, alert prose or
   incidental defaults; a string in a file does not prove its code path runs.
2. Prove shared behavior through REST, SDK, CLI, MCP, web, edge, and host layers.
3. Record every web journey through the same map used by automated checks.
4. Keep known gaps explicit. A missing fixture is not a passing test.
5. Separate offline, integration, Development, and destructive manual tiers.
6. Run live mutation only in the dedicated Development QA organization.
7. Tag and delete every live resource. Treat cleanup proof as an assertion.
8. Never default a mutating suite to Production.
9. Resource-budget regressions preserve workload boundaries and memory limits;
   fixture synthesis must not dominate the structure being measured. The GC
   repeated-manifest regression generates distinct 64-character SHA fixtures
   without per-byte conversion loops or a retained million-string cache.
   Volume-gateway reads also cover mapped zero image blocks mixed with stored
   bytes and true file holes, range/EOF boundaries and immediate output failure.
   Their discard benchmark reports allocation/dispatch cost, never wire throughput.
   Sparse-file holes do not evict a cached block before its next mapped piece:
   byte-exact range tests also bound object fetches, including nonzero image
   blocks and hole-only reads. Keep read-ahead bounded rather than caching the
   whole file to avoid duplicate fetches.
   Independent randomized image rounds own separate in-memory CAS maps, sharing
   only immutable seed objects; keep every round and publication byte check
   without retaining unreachable commits from earlier rounds.
10. Lost-acknowledgement fixtures synchronize storage commit separately from HTTP
    completion. A client deadline does not prove the remote commit happened.
    Use a bounded commit barrier; preserve the request deadline, single-attempt
    semantics and byte-exact failure assertions.
    Signed Worker uploads stay streamed and single-attempt: Bun 1.4.2 uses a
    fresh upstream connection for streamed bodies to avoid pooled-upload socket
    resets under competing S3 refusals. Reads and buffered deployment metadata
    retain pooling. This trades per-upload TCP/TLS setup for correctness, not a
    claimed speedup. Keep the unique byte-exact CAS winner, valid loser statuses,
    real credential expiry/revocation and scoped-cleanup assertions unchanged.
11. Preview correctness requires the intended app instance and a fresh challenge,
    not a marker substring or a generic WebSocket echo. Clock corrections must
    neither erase admission tokens nor mint extra burst capacity; refill resumes
    from the corrected clock without negative token debt. The preview protocol
    and token-bucket regressions use local servers/injected clocks, not fleet
    certification.
12. The complete edge streaming suite runs through `bun run test`, including a
    preflight against the production Bun floor. The local-development bypass
    cannot authorize test evidence. Pure runtime-version unit tests may still
    be invoked directly on older Bun; streaming results from it are not valid.
13. A failed response must close both the upstream work and the downstream
    connection, not merely release a semaphore. `proxy-streams` runs real
    loopback socket/HTTP fixtures in separate processes, without a database.
    Healthy buffered drains retain their long timeout; failed bodies get a
    short finite teardown timeout. Neither these checks nor local runtime
    preflights certify a live fleet.
14. Native HTTP streaming needs its own runtime/OS calibration, not just a
    version floor. Run `bun --no-env-file tests/test.ts run native-http-calibration`
    or `bun --cwd apps/edge run calibrate:runtime`. The integration suite uses
    two competing processes and 32 complete 64 MiB downloads, without retries.
    CI runs it separately on its pinned Bun; failed/missing/partial responses
    produce `FAIL` and a nonzero exit, not a skipped test or passing benchmark.
    Local Darwin arm64 runs captured `InvalidHTTPResponse` on Bun 1.4.2 and
    independently inspected malformed chunk framing on 1.4.3/1.4.4. A passing
    cohort on another runtime/OS cannot erase those failures or certify a fleet.
    Runtime pins stay unchanged until a replacement is independently proved.
15. Healthy rate-limited fixtures need a finite no-demand budget longer than
    their complete planned drain: native/socket buffering can hide application
    pulls while the reader progresses. Failure routes retain their accelerated
    deadlines; calibrating a fixture must not change the production timeout.
16. Child inventory uses the same total order as the flat list: creation time
    descending, then unique ID descending. State-only transitions must not
    duplicate or skip children whose creation timestamps tie. Both child-list
    forms select narrow, org-scoped member keys before fetching wide rows, so
    newer unrelated siblings cannot dominate page reads. Regressions exercise
    actual route/query builders against owned PostgreSQL rows; local HTTP load
    proof is not live guest lifecycle or fleet certification.
17. A paused JavaScript client does not bound its kernel TCP receive queue.
    Stalled-client fixtures share `socket-receive-buffer.fixture.ts`: request
    64 KiB before sending HTTP, verify the native readback, and fail closed on
    unsupported platforms or descriptor/native-call changes. The private
    `node:net` descriptor is a pinned-runtime fixture risk, not a product API.
    Keep the 16/32 MiB producer bounds, full victim bytes, exact disconnect
    release and same-transport greedy negative controls. Kernel calibration
    does not repair or qualify unrelated native HTTP framing failures.
    Start the stalled observation only after the client's first response bytes,
    not when its request is sent. The edge greedy negative control deliberately
    delays response startup beyond the two-second observation interval; the
    existing subprocess watchdog still bounds readiness. Preserve all byte,
    receive-buffer, cancellation and post-readiness observation limits.
18. Python SDK CI creates a temporary virtual environment using the selected
    interpreter, then invokes that environment's `python -m pip` and
    `python -m pytest`. Never bypass externally managed Python protections.
    Live E2E remains separately credential-gated, not an offline passing claim.
19. Integration worker slots are leases, not shared fixture state. Both blocking
    and coverage lanes set `TEST_DATABASE_TEMPLATE_URL` to the pristine migrated
    test database and `TEST_SLOT_DATABASE_URL` to its `_w{slot}` copies. Reset
    each slot before every file, including sequential reuse. Missing ownership
    settings or a failed reset must fail the file before its tests start.
    Never scope a global billing verifier to fixture IDs to hide ambient rows.
20. Host command handoff is not guest execution. `host-command-claims` uses
    real PostgreSQL row locks and overlapping pollers to check archive caps,
    unique delivery, lock release and backup → delete → post-delete ordering.
    Equal timestamps retain command-ID order; a former host's work cannot fence
    current-host commands or host-wide CAS collection. The focused command runs
    claim and long-poll files in separate processes.
    Teardown removes only its test organization's deletion history, after every
    sandbox deletion and organization cleanup; hard-delete triggers retain it
    even after those fixtures are gone.
    Run against a fully migrated owned database; skipped integration cases
    provide no correctness credit. Native direct-claim receipts and query plans
    do not certify a live host, fleet, or end-to-end archive.
21. Budget bounded PostgreSQL fixtures for WAL and `VACUUM FULL` rewrite space,
    not just table bytes. `max_wal_size` is a checkpoint target, not a hard
    storage ceiling. Preregister fixed housekeeping and free-space gates;
    resource exhaustion leaves that cohort unqualified. A separately
    preregistered runtime/cohort cannot rewrite the failed original. Logical
    query-buffer reductions do not establish latency, writer or fleet wins.
22. A failed reference calibration blocks candidate timing. Preserve every
    scheduled slot and its done/error/missing state; missing or failed windows
    have null percentiles. Stop on the first preregistered correctness, resource,
    dispatch or precision failure. A complete earlier window is an observation,
    not a replacement A/A pair or proof of writer nonregression.
23. Configuration safety is a runtime boundary, not source spelling or error
    wording. Reject invalid and immutable-key writes before either database is
    accessed, without changing cached policy. A bad persisted row uses the
    default only on a cold key; otherwise retain its last valid value, flag the
    rejection, and recover when repaired. The focused config files run in
    separate Bun processes so module mocks cannot leak across them.
24. A guest can reject a file destination before consuming its upload body.
    Preserve its queued negative acknowledgement after a closed network write,
    rather than replacing the filesystem refusal with an internal proxy error.
    An early positive acknowledgement cannot complete an unsent upload; client
    body resets/truncation remain failures. Keep frame caps and existing
    deadlines unchanged. Real local Unix/TLS fixtures do not certify a guest VM
    or the live fleet.
25. A container greeting is not a successful container run. Preserve the actual
    command exit status instead of a trailing log filter's status, and require
    both a successful exit and the expected output. Docker journeys respect the
    selected template's catalogue minimums without adding a sizing retry.
    Controlled-process oracle tests and local Docker-engine smoke do not
    certify Platinum guest kernels, lifecycle behavior or under-load delivery.
26. Fixture teardown joins background writers before deleting their files.
    HTTP fixtures retain the non-daemon-worker/short-idle-poll convention rather
    than paying the stdlib's idle polling delay for every completed request.
    Replica fixtures cancel their daemon and join its mount commit loops before
    `TempDir` cleanup; cancellation alone does not finish state-file writes.
    Keep request, body, cleanup and product deadlines unchanged; verify owned-file
    lifetime and final listener/thread cleanup, not incidental polling values.
27. A queued lifecycle request must still fit its response and cleanup reserve
    before consuming a shared mutation grant. Undispatched work cannot spend the
    next healthy request's slot. Preserve FIFO order, real-grant spacing,
    cancellation and existing deadlines; prove actual successor requests and
    exact bytes instead of pinning an internal wait duration.
28. Parallel creates share a per-check budget transaction: checking the cap,
    reserving against the run and charging the check cannot race. Synchronize
    adoption bookkeeping with that transaction, but keep HTTP and guest waits
    outside it. A separate check retains its own allocation; failed or uncertain
    attempts do not gain refunds. Prove real request/resource counts, and never
    turn a budget-limited incomplete journey into a pass.
29. Direct creation recipes use the same pre-dispatch run/check reservation as
    managed creates. Reserve a complete fixed burst before sending any request;
    insufficient budget leaves it unexecuted, not silently reduced. Register
    returned owned IDs through adopt, preserve existing retry/timing boundaries
    and distinguish budget exhaustion from API refusal. Fully funded workloads
    and cleanup must retain their original behavior.
    Fixed fork batches likewise reserve every child before seeding or dispatch;
    their unchanged parent/three-fork matrix must fit both budgets. Offline
    lifecycle fixtures preserve symlinks rather than following their targets,
    including dangling links through snapshot, clone and restore.
    Their acknowledged deletions release only owned backing files; metadata-only
    deletion must not accumulate data or turn later fixture cases into ENOSPC.
    Already-removed backing roots delete idempotently; real filesystem errors
    retain ownership and fail instead of acknowledging or losing the resource.
30. Benchmark lifecycle waits use one monotonic budget, including retry backoff;
    rate-limit-adjusted measurement clocks are not deadline authority. Late ready
    replies cannot pass. Preserve tighter parent deadlines/cancellation, isolate
    each caller's guard per thread, and restore it on every exit. Existing retry
    schedules remain unchanged while budget permits them. Attempt guards bound
    socket timeouts and adjudicate observed replies; this is not a replacement
    DNS or total-stream deadline transport.
31. Rate-limit-adjusted benchmark clocks and `rate_limited.ms` exclude only
    consumed retried-429 response time plus measured backoff, not its requested
    duration. Record elapsed waits on normal completion, deadline and cancellation
    alike; partial waits cannot produce negative elapsed measurements. Preserve
    physical HTTP outcomes, retry schedules/flags and per-thread timing isolation.
    Local interrupted/funded HTTP regressions are measurement proof, not faster
    successful operations or live under-load qualification. Metadata helpers retain
    their existing wait/transport semantics, but close consumed retry responses
    before waiting so interruption cannot orphan them. No new deadline is added.
32. Native family workers inherit the stress phase's original monotonic end,
    including time spent queued behind other families. A forward wall correction
    cannot skip still-funded recipes; a backward correction cannot admit new
    mutations after the independent load has ended. Explicit per-case cleanup
    failure categories remain unproven even beside a contradictory `pass` status
    and a later clean sweep. Refreshing nightly details retains the original
    battery's unfinished disposition; later completion cannot regrade it green.
    Full-bank local HTTP/process/filesystem execution under independent pressure
    proves recipe execution, not live VM lifecycle or all eight canonical loads.
    Snapshot eviction additionally requires both CP timestamps and either a
    nonempty matching current capture token or the legacy upload-after-stop
    proof. A later stop-completion/reconciliation timestamp must not invalidate
    the current capture's ACK. Missing/stale/partial evidence retains every
    local copy; offline SQL and isolated PostgreSQL proof do not regrade a
    previously invalid live load or certify the fleet.
33. A subprocess matrix gives each independent CLI input/value invocation its
    own test and normal timeout. Do not make twelve cold starts share one
    cumulative deadline, raise the timeout, drop a mode or weaken wire assertions.
34. CP `health_ms` measures client HTTP round-trip, including a cached or live DB
    probe, not event-loop scheduling. Do not relabel old fields into new evidence.
    Preserve the 50 ms excess-health and 1,000 ms WebSocket budgets. W6 records the
    actual worst socket and client gap-start time, including window edges; these
    witnesses locate silence but cannot distinguish server delay from client pause.
35. Snapshot-upload cancellation discards queued cache primers within the existing
    one-second bound, but joins already-active writers before returning. A queued
    backlog needs a deterministic barrier, not a timer during large filesystem I/O.
    Keep cancellation errors, no-manifest publication and active-writer ownership
    assertions; these fixture controls are not live-storage performance evidence.
36. Cold-image warming fixtures control the existing memory-info input rather
    than assume other CI jobs leave enough RAM. Keep real sparse extents, exact
    data-byte reads and measured page-cache residency. A constrained-memory
    counterpart must leave cold data untouched; do not lower production admission
    thresholds or count this local policy fixture as a live resume speedup.
    Hot-image fixtures populate only the three real data extents, not sparse
    holes that can evict those extents under a bounded cgroup. Preserve the
    256MiB image, 24MiB data, measured hot fraction and zero-read hot skip.
37. A one-shot fixture host must await drive-sync planning before reading its
    command queue. `completeMerge` starts that planner asynchronously; returning
    from the merge does not mean every sync command is visible. Use the existing
    `syncsFor` barrier before the pending handoff and host reports. Preserve the
    five-second handoff deadline and all applied/current assertions.
38. Inference token rows and their settlement outbox commit before asynchronous
    period accrual finishes. After observing the expected tokens, wait for the
    owned inference settlements to ship before comparing monetary totals.
    Preserve the exact prices and test deadlines; neither visible token rows
    nor an arbitrary change in the total proves settlement completion.
39. Cache-race integration fixtures share a controlled monotonic clock across
    queue budgets, cache age and admission overlays. Keep the 50ms caller budget
    and real SQL/winner/loser assertions; slow fixture coordination must not
    silently turn the functional cache test into an unrelated latency SLO.
40. Queued cancellation shares the scheduler's snapshot/launch lock. HTTP200
    `stopped` must never dispatch later; if launch wins, return202 and interrupt
    the active worker instead. Offline regressions use real HTTP, status files
    and an owned Unix process, not a live tenant or a passing fleet claim.
41. Heap retention needs one real snapshot publication, not four heap walks in
    one test watchdog. Seed three historical JSON files with distinct mtimes;
    keep the four-candidate/keep-three boundary and assert exact survivors plus
    the new snapshot's real JSC format. Existing deadlines remain unchanged.
42. Latest-command fixtures generate histories in deterministic batches of four,
    then bulk-insert their sandbox, billing-anchor and command rows. Preserve
    all 44 sandboxes, 11 tombstone UPDATEs and their deletion-ledger triggers,
    the 40000-command background, query/plan comparisons and five-second setup
    watchdog; await every producer before cleanup.
43. Full-server host-resume checks own an instrumented child through readiness,
    request/audit drain and physical exit before deleting SQL fixtures. Boot and
    independent fixture roots share the unchanged setup watchdog; child LCOV
    reports join the normal CI coverage glob. Ready fixture hosts answer a real
    certificate-verified HTTPS proxy on an ephemeral loopback port, rather than
    racing the real health worker with unreachable example addresses. Preserve
    all six authentication, host-confinement, scope and resume/read consumers.
    Batch independent host/key INSERTs without dropping factory defaults,
    credential identities or cleanup ownership.
44. Crash-test readiness files publish only after a complete write and atomic
    same-directory rename. Existence alone does not prove complete JSON. Join
    the killed child even if readiness parsing fails; retain exact journal,
    receipt and lost-request assertions and remove unpublished temporary files.
45. Coverage banks share the runner's CPU budget: run unit and integration banks
    in sequence, each bounded by the detected CPU count and its existing cap.
    Do not overlap two independent worker budgets and mistake instrumentation
    starvation for a product failure. Preserve every file, per-file isolation,
    cloned database, LCOV report, fixture workload and watchdog.
46. Local snapshot start tests observe real transfer-gate waiters, occupied slots
    and restored identity, not a filesystem/proc/scheduler latency cutoff. Reuse
    the existing gate deadlock guard; release owned slots and join producers
    before lifecycle release, temporary-directory deletion or global restoration.
    Counterfactual slow work must pass; an actual queued acquisition must fail.
    Source-string, comment and wiring guards are not behavior evidence; remove
    them rather than re-pinning implementation text or counting them as coverage.
47. Completed start/resume and stop/pause answers read only their `last_start`
    or `last_stop` JSON record, not unrelated user metadata. Keep committed
    restore types, request-time freshness, stop-command identity, unknown/null
    records and in-flight response semantics unchanged. The real route suites
    include near-limit unrelated metadata with conflicting top-level fields.
    A local measurement of this final response-field query is not complete
    lifecycle latency, guest execution or fleet performance evidence.
48. File and SSH route guards read only sandbox identity, state, deletion and
    address fields. Keep the existing prepared-query scope predicates and fresh
    per-request row read; the exec cache must not hide a stop or tombstone.
    Session administrators and host credentials remain tenant-scoped; only the
    existing bare-admin predicate bypasses organization scope. Activity updates
    and request/transfer budgets stay unchanged. Owned PostgreSQL/HTTP guard
    measurements are not complete file-transfer latency or live fleet evidence.
49. Chunk-filter regressions keep the 16M-entry/64MB base, 140k mutations,
    4,096 probes and 2M-row refresh. Assert exact prefix membership, cardinality
    and reports arriving while the final scan page is held; release and join
    the refresh even when an assertion fails. Unit-test wall-clock cutoffs
    cannot distinguish filter cost from GC or runner preemption and do not
    gate correctness. Empty filter buckets reuse the shared empty array without
    allocation, sorting or an event-loop callback. Every nonempty bucket still
    yields, and live additions to skipped buckets and drops are replayed before
    publication. Large scan fixtures supply distinct opaque 40-bit prefixes
    across all 256 buckets, not two million unnecessary cryptographic hashes.
    Configured bounds, test watchdogs and independent under-load latency and
    correctness gates remain unchanged.
50. Concurrent cap-segment merge fixtures wait for a committed sampler round
    before the first merge and between unchanged three-sandbox chunks, not a
    lucky number of writes within the merge's elapsed time. Keep all twelve
    sandbox fixtures and exact monetary, deletion and open-segment invariants.
    Propagate writer failures; stop, join and close the writer even on error.

## Running everything against a region

A second region is the case none of the offline or integration tiers can see:
they have one database, one bucket and one control plane. Everything below runs
against a live deployment and is how `us-east` was actually shaken out.

```bash
# the whole product surface, through one region's API
PT_API=https://us-east.api.platinum.dev PT_KEY=<admin token> \
  PT_TEMPLATE=<a template resident there> verify/feature-matrix-e2e.sh

# what makes a REGION a region: in-region image build, foreign-template
# handling, fleet-wide listing, its own health gauges
PT_API=... PT_KEY=... verify/region-e2e.sh

# credentials, proved from the ORIGIN's own log rather than a response
bash verify/origin-fixture.sh install <host-ssh-target>
ADMIN_TOKEN=<token> PT_API=... PT_HOST_SSH=<host> PT_TEMPLATE=... \
  verify/secrets-live-e2e.sh
bash verify/origin-fixture.sh remove <host-ssh-target>

# manual tier: cut the region off from its home database and watch it serve
PT_API=... PT_KEY=... PT_CP_SSH=<cp-ssh-target> PT_TEMPLATE=... \
  verify/region-outage-e2e.sh
```

Three things are worth knowing before the first run.

**A template is not a given.** These suites default to production's template
names, which do not exist in a new region. Pass `PT_TEMPLATE`, or let
`region-e2e.sh` build one from an image — that is one of the things it proves.

**The template decides what the guest can do.** A minimal image has no `wget`,
no `python3`, no daemon to expose, and every probe that needs one reads as a
failure of the platform rather than of the fixture. `secrets-live-e2e.sh` now
picks whatever HTTP client the guest actually has; the feature matrix still
expects a template with a real userland.

**The secret proof needs an origin, and the origin needs the host's trust.**
`origin-fixture.sh` installs an HTTPS listener, puts its certificate in the
host's trust store and its name in the host's `/etc/hosts` — the egress proxy
resolves and verifies on the way out, so both are load-bearing. The host agent
caches the trust store at startup, so a certificate installed after it started
is not trusted until it restarts. Always run `remove` afterwards: a test
certificate left in a host's trust store is a standing trust decision nobody
made.

## Commands

```bash
bun run test:flows
bun run test:flows:list
bun tests/test.ts list cli
bun --no-env-file tests/test.ts inventory
bun tests/test.ts run sdk-ts cli mcp
bun run test:flows:offline
bun tests/test.ts recorder sandbox-lifecycle > /tmp/flow.mjs
bun --no-env-file tests/test.ts run host-command-claims # owned migrated PostgreSQL required
```

PR authors can request the existing isolated-lane live/dynamic battery with
`test-live`, or include a preregistered performance comparison with `benchmark`.
The candidate must already be deployed to that lane at its full commit SHA.
See [the PR gate contract](../verify/giga/LOADLAB.md#pr-live-and-benchmark-feedback)
for exact-source results, default coverage, exclusions and one-attempt behavior.

`eval-honesty` uses the caller-selected `python3` without a login-shell PATH
reset. Select Python 3.11 or newer before running it; macOS's bundled Python 3.9
does not implement the evaluator's `unittest.TestCase.enterContext` fixtures.

### Read-only journey inventory

`bun tests/test.ts inventory` exports the canonical `flows` and `suites` registries
as structured JSON; it does not select, validate against live fixtures, or run a
suite. Prefer the `--no-env-file` invocation above for observer tooling so Bun
does not automatically load repository environment files. No QA key, target
configuration, personal CLI profile, or recording is needed.

The v1 object contains `availability`, `source: {path, sha256}`, `scope`, `rows`,
and `suites`. Every journey includes its surfaces, suite references, edge cases,
explicit gap or `null`, recorder-mapping availability, and canonical
`recorder_steps` (action/caption plus path or selector where applicable).
Journeys without a recorder have an empty steps array. Suite definitions include
tier, description, command tokens and working directory. Counts follow the
registries; there is no second journey/suite list in the observer.

Every journey is explicitly `UNPROVEN`, with execution evidence `unavailable`.
A recorder mapping is not a recording, an offline pass is not live proof, and
missing QA/live receipts never become a passing status. Existing `list`, `plan`,
`run` and `recorder` commands keep their separate behavior.

`verify/giga/journey_inventory.py` loads this export for read-only panels, strips
inherited credentials and Bun options, and disables automatic environment-file
loading. It caches owned snapshots by registry/static-import and Bun executable
disk identity, including unavailable results; frequent unchanged refreshes do
not spawn Bun. Missing source/tooling, failed or malformed exports, and a source
SHA256 mismatch produce explicit `unavailable` data with a reason, not a
successful empty registry. Source/tool changes trigger rediscovery.

The inventory's `source.sha256` identifies the raw `tests/test.ts` definition
bytes only. It is not a product, execution, oracle or frozen C8 instrument hash,
and is never substituted for a saved receipt's source authority. Observer
metadata cannot re-certify historical native records: their own pinned
catalog/instrument/case-set identities still govern qualification. The native
instrument fingerprint includes every non-test Giga Python module, so adding an
observer module changes the current instrument identity too. That policy is
unchanged: historical records with a different identity remain unqualified;
neither hash exclusions nor archived-receipt rewrites conceal the mismatch.

### Shared baseline and additive features

`verify/giga/benchmark_catalog.json` references the existing flow map and suite
commands rather than copying them. Feature selections inherit the baseline;
do not mix the explicit `baseline` selector with feature IDs.

```bash
bun tests/test.ts plan baseline
bun tests/test.ts plan files snapshots
bun tests/test.ts run feature:files feature:snapshots
python3 verify/giga/giga.py benchmark plan files snapshots
```

Planning is credential-free. The resolved plan lists excluded integration,
Development and manual tiers instead of silently treating them as executed.
Live mutations still require the dedicated QA fixtures and tier opt-in.
The native bank's case/family counts and resource budgets come from the resolved
plan. The discovery domain has 10,752 executable payload configurations; neither
definition count is a pass count. Fixed-cohort execution and immutable
reference/candidate commitments,
cleanup and the null-gated p95 objective are documented in
[`verify/giga/LOADLAB.md`](../verify/giga/LOADLAB.md#shared-baseline-additive-features-and-correctness-first-objective).
Diagnostic error, skip and cleanup-blocked sets can overlap and are not an
alternative pass count. Missing historical prior-oracle results stay unknown.
Recorded load, case and continuous-victim request cohorts are kept separate;
load-only refusal counters do not measure all test traffic.


The offline aggregate expects package dependencies to be installed. The CI
workflow runs each package in a clean, isolated job instead.

When the bindings skip guard fails in `infra-sh`, it prints the complete runner
summary and the failed Node suite's log before CI deletes its guest. An allowed
skip still cannot turn a genuine suite failure into a passing result.

Development suites require both:

```text
PT_API_URL=https://api-dev.platinum.dev
PT_QA_API_KEY=<dedicated QA organization key>
```

The runner rejects other live API URLs. It never reads a personal CLI profile.
Fleet-chaos suites additionally require `PT_ALLOW_FLEET_CHAOS=1`.

### Correctness during load

`bun tests/test.ts run giga-harness` checks the load harness's failure detectors,
not the live platform: wrong bytes/output, generator saturation, incomplete
sampling, missing baselines/repetitions, and skipped or failed measurements must
not become a green verdict.
The blocking `test-guards` CI job discovers and runs the same `test_*.py`
detector regressions and rejects an empty discovery.

Versioned run evidence retains failed-response latency, qualified sparse tails,
completion-window boundaries, configured/achieved load and client waiting versus
last-attempt time. HTTP success is not correctness goodput. Fully verified file
checkpoint/byte counters have their own explicit observation denominator; absent
legacy evidence stays unavailable. See `verify/giga/LOADLAB.md` for the contract.
The safe scenario matrix separates eight resource conditions from observed
pressure. Post-load recovery has fresh probes, independent repetitions/counters
and verified generator shutdown; it cannot turn a stress FAIL into PASS. Actual
configuration and product/instrument/baseline identity gate regression
interpretation. Legacy or incompatible receipts remain inspectable side by side,
without pooled percentiles or causal/statistical win claims.


`giga-durability-live` runs the client-oracled file workflows through real
stop/start, fork isolation, and named snapshot clone/restore, including logical
sparse holes/EOF, fsynced atomic replacement, directory rename, deletion/recreation
and rollback absence checks. `wf.files.atomic_visibility` adds one writer/two
readers, complete client-owned A/B payload checks during real request overlap,
typed transport/refusal counters and a distinct final payload checked before and
after stop/start. Offline regressions inject mixed/partial/stale bytes, ambiguous
write acknowledgements, socket failures, missing overlap and retention failure.
A file-service 404 after a matching inventory remains a request/read failure,
not confirmed missing data; independent missing paths and wrong bytes still fail.
In addition to the
Development requirements above, set `GIGA_TARGETS` to a private JSON fixture whose
`dev` entry uses `api: "https://api-dev.platinum.dev"` and
`key_env: "PT_QA_API_KEY"`, not a personal key file. Use a Python 3 guest template.
The check refuses an unmatched QA key before creating resources.

For load, the same checks are concurrent victims in Load Lab's durability presets.
`giga-load-nightly` is manual and runs on the bench CP against the isolated lane,
under its lock. It requires that machine's existing token/key files; no secret is
passed in arguments. An isolated bench/lane fixture must explicitly set
`meta.file_workflow_isolated=true`; this never permits Production.

Keep the evidence tiers separate: an offline detector pass, a no-load live
durability pass, and a mixed-load run are different claims. Saved reports list
unproven coverage and cleanup uncertainty. API deletion is not physical host
reclamation, and a finite battery cannot certify every feature under every load.
### Paired evaluator honesty

`bun tests/test.ts run eval-honesty` executes the actual exam-v6 scorer's
falsification cases and semantic regressions. The blocking `test-guards` job
discovers the same tests, rejects empty discovery, and runs `sim.py --smoke`.
Required workload/metric cohorts cannot disappear through renormalization;
missing client confirmation cannot certify host-only speedups. Incomplete,
erroring or mismatched correctness controls and `no_giga` remain unproven.
The first correctness failure is retained rather than overwritten by a
candidate-only retry. Published historical exams keep their original semantics.

These are offline synthetic evaluator checks, not fresh live A/A calibration.
Read-only replay of existing suite receipts is a separate evidence tier; neither
it nor the native Giga stress matrix retroactively certifies a new exam's live
noise model.

### Guarded volume synchronization

`host-reliability` and CI's Linux host-agent Go suite exercise real SQLite
database/sidecar preservation. Holder discovery avoids anonymous/socket/pipe
descriptor payloads and is bounded within the existing guest execution budget.
Incomplete inventory remains `HELD`, never permission to replace the database.
Regressions cover held hard-linked database inodes, stalled inventory, preserved
bytes, staging cleanup and a later healthy retry. The direct Linux script smoke
does not replace live QA volume/mount evidence.

The same suite runs `internal/volseq`: real-file regressions cover incoming puts,
removals and linked-commit relabels at four observed-write boundaries: debounce,
snapshot read, ownership RPC and snapshot publication during that RPC. They
preserve size/mtime, verify the local bytes and outgoing base, and reject a later
update based on a falsely accepted relabel. These Linux component checks do not
replace live volume entitlement, guest-mount or fleet evidence.

### Full and incremental volume indexing

`TestVolumeIndexPreservesFullAndDeltaContent` publishes real ext4 indexes through
`volIndexer.Build`: partial dirty input with no base, actual tracked image
mutations and a delta, then a full rebuild. It verifies complete paths, published
pages, sparse file bytes, metadata, symlinks and unchanged/changed ownership VIDs.
CI builds the static `pt-volfs` helper before host-agent Go tests and requires
`mke2fs`; local runs need `PT_VOLFS_TEST_HELPER` set to a compatible helper.
A missing helper is unqualified, not filesystem evidence.

`BenchmarkVolumeIndexBuild` times the outer production build, not only its
internal delta/page routines. Its no-dirty and dense-dirty full rebuilds validate
each published result with the timer stopped and report allocations, not fake
throughput based on total image size. Full rebuilds do not need dirty-block
expansion; incremental builds still deduplicate and sort their dirty blocks.
These helper/file/fixture-store checks do not prove VM lifecycle, live object
storage or fleet performance. Under-load comparisons additionally require every
dynamic transition and measured output to pass, active independent CPU/I/O load,
bounded offered backlog and complete worker/file cleanup before any timing score.



### Cross-client live regression gate

`bun tests/test.ts run client-surface-live` uses the same real QA guest through
the TypeScript SDK, Python sync/async SDKs, CLI subprocesses and MCP stdio. It
checks binary/ranged files, atomic replacement, watches, managed process streams,
PTY resize, preview token enforcement, origin-observed secret substitution,
HTTPS webhook lifecycle delivery/HMAC and volume commits/mounts. Failures are retained while independent checks continue;
resource deletion is asserted before exit.

Prerequisites: install/build `packages/sdk-ts`, install `packages/cli` and
`packages/mcp`, and install `packages/sdk-py` in an isolated Python environment.
`PT_PYTHON` selects that environment's interpreter. By default the suite builds
and deletes a fresh Python template with the current guest agent. `PT_TEMPLATE`
can select a ready rich template with Python and current process/volume support.
Volumes must be enabled for the QA organization.
The expiring QA key must be attributed to that organization's owner/admin;
userless full-scope keys intentionally cannot manage tenant secrets.

The full client suite passed on Development `574f75e94cf3` on 2026-09-27
(`qa-client-surface-1790548109097`), including preview revocation, origin-observed
secrets, signed lifecycle webhooks and gateway/guest volume persistence. The
run's failures and repairs are recorded in #1310, #1312 and #1313. This dated
proof does not replace the exact-SHA gate for later releases.
The suite does not change operator feature flags. An operator-scoped temporary
fixture must restore its original flags and QA override, with an independent
rollback deadline. Disabled features are failures, never silent passes.

`PT_E2E_RECEIPT` optionally writes the resource IDs and individual check results.
Credentials stay in environment variables; signed preview tokens and dummy
secret values are redacted from failures. TypeScript requests and the published
sandbox origin are checked against Development, catching cross-lane `api_url` regressions before sending
credentials elsewhere. The CLI uses an isolated temporary home/config directory.

## Adding a feature

Update `tests/test.ts` in the same change as a new user-facing operation.

- Add or extend one journey.
- List every applicable surface.
- Map at least one focused suite.
- Name at least three boundary or failure cases.
- Add recorder actions when `web` is a surface.
- Record an unresolved fixture or product hole in `gap`.

`bun run test:flows` rejects unknown suites, duplicate IDs, web journeys without
recorder mappings, and under-specified edge-case lists.
