// Classified auto-retry for template builds — the 2026-07-24 build-flakiness incident.
//
// THE INCIDENT: 35 of 185 template builds (18.9%) failed over 7 days; ~90% of them
// were TRANSIENT — registry/DNS/apt/uv/git-bake network blips mid-Dockerfile, a
// cgroup EBUSY, a host rolled mid-build. Proof they were transient: identical
// rebuilds (SAME name, e.g. kortix-default-7f989bb9735b) FAILED then SUCCEEDED
// minutes later once Kortix re-triggered by hand. But Platinum had NO auto-retry —
// every template.build_* op is maxAttempts=1 (hostCommandPolicy.ts) — so ONE blip in
// a 3-minute, 39-step Dockerfile permanently marked the template `failed`, surfaced
// "Build failed" to the customer, and downstream sessions 500'd with "Provisioning
// failed via platinum" until the next background sync. Embarrassing and avoidable.
//
// THE FIX: retry a failed build automatically (up to BUILD_MAX_ATTEMPTS total) UNLESS
// the failure is deterministic — the same inputs will fail again, so a retry only
// burns build CPU and delays the real signal. The retry is driven ONLY by an explicit
// host 'failed' completion (hosts.ts /commands/complete), where the build process has
// already EXITED → a rerun cannot race a live rootfs writer. It is deliberately NOT
// wired through hostCommandPolicy.maxAttempts (kept at 1), because that knob is ALSO
// read by the reconciler's visibility-timeout reaper — which would then re-enqueue a
// build that is merely PAUSED-for-boots and STILL RUNNING on the host → two builds
// racing the same rootfs write (the exact hazard the policy file warns about).
//
// DO NOT drop BUILD_MAX_ATTEMPTS back to 1 or delete the classifier without a
// replacement — the 18.9% customer-visible failure rate comes straight back.
// Regression-guarded by buildRetry.test.ts.

// 3 total attempts (1 original + 2 retries). Each attempt reuses podman's layer
// cache, so a rerun only re-executes from the flaky layer — cheap, not a full rebuild.
export const BUILD_MAX_ATTEMPTS = 3;

// Which host_command ops are podman image builds (the ones this retry governs).
// Scoped to build_from_* ON PURPOSE: template.patch (no podman rebuild) and
// chunkify/boot_test/cancel have their own semantics and are left untouched.
export function isBuildOp(op?: string | null): boolean {
  return !!op && /^template\.build_from_/.test(op);
}

// A build failure is TERMINAL (fail fast, no retry) when re-running with the same
// inputs will deterministically fail again. Everything NOT matched here is treated as
// transient and retried. Denylist over allowlist ON PURPOSE: the incident showed the
// transient space is huge and open-ended (every network dependency across a 39-step
// Dockerfile), while the deterministic space is small and nameable. A NOVEL transient
// must retry, not fail — so the default is retry.
//
// Reads BOTH the wrapped errorMessage ("podman build: exit status 1") and the last
// 32 KiB of buildLogs (which carries the real failing line — the dispatcher packs it
// into result.buildLogs on failure), because the real cause lives in the logs.
/**
 * The builder ECHOES each Dockerfile instruction before running it:
 *
 *   STEP 8/39: RUN case "$(uname -m)" in x86_64) ... ;; *) echo "unsupported uv
 *   architecture: $(uname -m)" >&2; exit 1 ;; esac
 *
 * That is SOURCE, not output — the `*)` arm above never ran, the architecture
 * was fine, and the build went on for another 31 steps. But the denylist below
 * substring-matches the whole log, so `/unsupported .* arch/` hit the echoed
 * text and marked the build terminal.
 *
 * Measured on prod 2026-08-05: a Kortix build hung 45 minutes on an apt stall
 * reaching archive.ubuntu.com — textbook transient, exactly what the retry
 * exists for — and was never retried because its own Dockerfile contained a
 * defensive error string. Any Dockerfile that says "no space left on device",
 * "permission denied" or "unsupported architecture" in an echo, a comment or a
 * guard clause silently makes its builds non-retryable.
 *
 * So strip the echoed instructions before matching. A REAL deterministic failure
 * appears in the builder's own output or the error message, never only inside
 * the text of a command that was about to run.
 */
function stripEchoedDockerfile(logs: string): string {
  const echoed = new RegExp(ECHOED_STEP, 'i');
  return logs
    .split('\n')
    .filter((line) => !echoed.test(line))
    .join('\n');
}
/** How such a line begins, in a build of several stages too, in the syntax JavaScript and Postgres share: scripts/alert-cron.ts leaves the same lines out. */
export const ECHOED_STEP = '^[ \\t]*(?:\\[\\d+/\\d+\\][ \\t]+)?STEP[ \\t]+\\d+/\\d+:';

// A build context that is not a .tar.gz: tar -xzf fails before podman runs
// (host-agent templates.go). Terminal (bad_build_context) and the tenant's
// input (isTenantBuildFault).
// The host now gunzips in process and says "gzip: invalid header"; a /from-patch
// file that is not gzip says the same after its stage prefix.
const BAD_BUILD_CONTEXT =
  /template\.patch: stage files\[\d+\] \([^)]{0,300}\): gunzip \S{1,300}: gzip: invalid header|extract build context:[\s\S]{0,400}?(gzip: invalid header|invalid compressed data|not in gzip format|unexpected end of file|unexpected eof in archive|does not look like a tar archive)/i;

/**
 * What podman prints when the registry wants a login, or refuses the one it got: the forms host-agent registry_login.go
 * lists (pullStatus, pullFailures). A registry says it of an image that does not exist, too.
 *
 * It is looked for in a whole build log, which holds what the owner's own steps print. So a bare "denied:" or "401" is not
 * enough: it has to follow what podman was doing. In lower case, and in the syntax that JavaScript and Postgres share, as
 * the build_failed alert matches it too (scripts/alert-cron.ts).
 */
const REFUSED_STATUS = '(?:invalid status code from registry|(?:received )?unexpected http status:|(?:received )?unexpected status code|statuscode:) 40[13]';
export const WANTS_LOGIN = [
  'unauthorized: authentication required',
  'requested access to the resource is denied',
  'unable to retrieve auth token: invalid username/password',
  `requesting bearer token: ${REFUSED_STATUS}`,
  `(?:reading manifest \\S+ in|pinging container registry) \\S+: (?:${REFUSED_STATUS}|(?:errors:\\s+)?(?:unauthorized|denied|authentication required)(?::|\\s|$))`,
].join('|');
export const LOGIN_WANTED = new RegExp(WANTS_LOGIN, 'i');

/**
 * The denylist, as DATA rather than a wall of `||`.
 *
 * Every entry carries a `sample`: the canonical text that must match it. That is
 * not documentation — buildRetry.test.ts iterates this array and, for each entry,
 * asserts BOTH directions:
 *
 *   - the sample inside an ECHOED Dockerfile instruction  -> NOT terminal
 *   - the sample in real builder OUTPUT                   -> terminal
 *
 * So a pattern added later is fenced automatically. That matters because this
 * denylist matches USER-CONTROLLED TEXT — a build log contains the customer's own
 * Dockerfile, their package manager's chatter, their filenames — and on
 * 2026-08-05 exactly that bit us: `/unsupported .* arch/` matched the string
 * "unsupported uv architecture" inside an echoed `case` arm that never ran, and a
 * build that had merely stalled on apt was marked non-retryable.
 *
 * Adding an entry without a sample fails to compile; adding one whose sample is
 * matchable from echoed source fails the test. Neither can be forgotten.
 */
export const TERMINAL_BUILD_PATTERNS: ReadonlyArray<{ name: string; re: RegExp; sample: string; host?: true }> = [
  { name: 'boot_test', re: /failed boot test|\[boot-test\] failed/, sample: 'failed boot test', host: true },
  { name: 'bad_image_ref', re: new RegExp(`invalid reference format|manifest unknown|name unknown|${WANTS_LOGIN}|repository name must be lowercase`), sample: 'invalid reference format' },
  { name: 'eperm_or_arch', re: /operation not permitted|unsupported architecture|unsupported .* arch/, sample: 'operation not permitted', host: true },
  { name: 'disk_full', re: /no space left on device|enospc/, sample: 'no space left on device', host: true },
  { name: 'rootfs_size_cap', re: /built image needs \d+ mb[^\n]*template size cap is \d+ mb/, sample: 'ERROR: built image needs 27620 MB (image 19546 MB + headroom) but the template size cap is 20480 MB. Shrink the image or raise the cap.' },
  { name: 'git_auth', re: /repository not found|could not read username|authentication failed|access denied|permission denied \(publickey\)|invalid username or password/, sample: 'repository not found' },
  { name: 'missing_copy_source', re: /copier: stat:[^\n]*no such file or directory/, sample: 'copier: stat: /x/y: no such file or directory' },
  { name: 'dockerfile_syntax', re: /dockerfile parse error|unknown instruction|unknown flag:/, sample: 'dockerfile parse error' },
  { name: 'base_image_unusable', re: /did not resolve to an alias|unsupported image-specific operation on artifact/, sample: 'did not resolve to an alias', host: true },
  { name: 'esm_missing_export', re: /does not provide an export named/, sample: "does not provide an export named 'getOAuthApiKey'" },
  { name: 'pip_no_record', re: /record file not found/, sample: 'record file not found' },
  // A RUN step in the TENANT'S Dockerfile exiting 127/126 is command-not-found /
  // not-executable: re-running the identical Dockerfile fails identically, so
  // retrying only delays their feedback. 2026-08-07: `RUN pnpm install` on
  // node:22-bookworm-slim (no pnpm) was classified transient, retried, and the
  // template then sat in 'building' until the 10-minute stall reaper terminalized
  // it — the tenant waited 20 minutes for "command not found", and it raised a
  // production Error alert on the way out.
  //
  // Matched on the BUILDER'S OWN error line, never on bare "not found", which
  // appears constantly in ordinary package-manager chatter.
  { name: 'run_step_not_found', re: /while running runtime: exit status 12[67]\b/, sample: 'while running runtime: exit status 127' },
  // The context object is immutable per upload, so every retry downloads the
  // same bytes and fails the same way. gzip and tar print in either order,
  // hence the bounded window rather than one line.
  { name: 'bad_build_context', re: BAD_BUILD_CONTEXT, sample: 'extract build context: exit status 2: gzip: stdin: invalid compressed data' },
  // The host refused the tenant's Containerfile before podman ran: a RUN
  // --mount buildah 1.33 would place outside its cache dir (CVE-2024-9675), or
  // a spec value that would add Containerfile lines (host-agent
  // containerfile_guard.go, specLineField). The same file is refused the same
  // way on every attempt and every host.
  { name: 'containerfile_refused', re: /containerfile refused( at line \d+)?: /, sample: 'Containerfile refused: line 4: RUN --mount=type=cache: id "../x" has a ".." path component' },
  // A Railpack build (host-agent build_railpack.go) whose own step failed, or
  // whose source could not be planned. It keeps no layers, so another attempt
  // is the whole build again.
  { name: 'railpack_failed', re: /railpack build failed: /, sample: 'Railpack build failed: a step exited with status 1' },
  // A build that needs more memory than a host lets one build use (host-agent
  // build_memory.go): another attempt needs as much.
  { name: 'build_memory', re: /the build needed more memory than the \d+ gib a build may use/, sample: 'the build needed more memory than the 32 GiB a build may use' },
  // A build with a store of its own (host-agent build_store.go) that needs more
  // disk than the store has, which is the same on every host. What follows can
  // say "no space left on device", which alone would be one host's full disk.
  { name: 'own_store_full', re: /the build ran out of disk space, of which it can use \d+ gib: /, sample: 'the build ran out of disk space, of which it can use 64 GiB: podman build: exit status 125' },
  // The same registry, image and login on every host (IMAGE_NOT_GIVEN below).
  { name: 'image_not_given', re: /the registry refused the login for |the registry has no image |the registry is at a private address, |the login for \S+ was removed from the app/, sample: 'the registry refused the login for registry.example.com/acme/web:1' },
  // The folder an app's site is built into, as it is (SITE_REFUSED below).
  { name: 'site_refused', re: /the site was not published: /, sample: 'The site was not published: there is no folder "dist" in the build.' },
];

/**
 * Did the build fail because the TENANT'S OWN command failed, rather than
 * because our infrastructure could not run it?
 *
 * The builder prints exactly one line when a RUN step exits non-zero:
 *
 *   Error: building at STEP "RUN ...": while running runtime: exit status 127
 *
 * That is the tenant's command, in the tenant's Dockerfile, exiting non-zero.
 * It is normal traffic, not an incident — and on 2026-08-07 it was recorded as
 * severity='error', which feeds host_error_spike ("a host emitted 8 error
 * events in 5m — host melting down") and recurring_failure. Eight retries of one
 * broken Dockerfile would have paged us claiming a host was melting down.
 *
 * The complement matters just as much: podman exiting 125 means it could not
 * CREATE the build container at all — our host config — and MUST stay an error.
 * That is precisely how the missing unqualified-search-registries surfaced the
 * same day (#499).
 *
 * Echoed Dockerfile instructions are stripped first, for the 2026-08-05 reason:
 * the builder echoes each STEP before running it, so a customer's own guard
 * clause containing this text is their source, not our output.
 *
 * ONE definition, used by both the host-event severity (api/hosts.ts) and the
 * build_failed alert query (scripts/alert-cron.ts). They are asserted to agree
 * in buildRetry.test.ts — two copies of this rule would drift.
 */
/**
 * The host refused to resume a sandbox because its guest address is taken.
 *
 * The host is AUTHORITATIVE here and the control plane is not: the CP decides
 * whether to re-place a box by looking for a live neighbour on the same host in
 * its OWN rows, and those can disagree with the machine. On 2026-08-07 the CP
 * believed 10.42.1.5 belonged to a sandbox on ams-1 while the VM actually
 * holding it was running on ams-3 — so the CP saw no conflict, sent the resume
 * to a host that could not serve it, and turned a recoverable placement problem
 * into a hard failed-start plus a production Error page.
 *
 * The refusal itself is correct and must stay: a duplicate guest IP is the
 * 2026-08-05 outage, where DNS resolves, TCP dies, and the user reads it as "no
 * internet". What was wrong is the CP's reaction to it.
 *
 * Both refusal wordings are matched — "held by sandbox X" (a tracked VM) and
 * "already reserved on this host" (an untracked occupant) — because the
 * distinction is about what the HOST could name, not about what the CP should
 * do. Either way this host cannot serve this box and another one can.
 */
export function isGuestIpConflict(errorMessage?: string | null): boolean {
  return /refusing to double-allocate/.test(errorMessage ?? '');
}

/**
 * The integrity gate refused an UNFROZEN backup capture — a torn instant of a
 * moving filesystem (the guest agent predates fs_freeze, or the clone outran
 * the freeze window), where the next attempt re-rolls the dice. Every observed
 * refusal on 2026-08-21/22 was followed by a clean upload within ~2 minutes,
 * while each one paged as an error.
 *
 * Benign for SEVERITY only, never for retry: unlike isBenignCommandFailure's
 * subject-already-gone races, the retry here is the heal and must run. The
 * host stamps the prefix (unfrozenCaptureRefusalPrefix, template_patch.go)
 * only when it KNOWS the capture was unfrozen — a frozen capture tripping the
 * gate keeps its own wording and stays a real error. If refusals stop healing,
 * the staleBackups alert pages within its window, so coverage is not lost.
 */
export function isSelfHealingCaptureRefusal(op?: string | null, errorMessage?: string | null): boolean {
  return op === 'sandbox.backup'
    && (errorMessage ?? '').startsWith('backup rootfs integrity gate (unfrozen capture, retrying): ');
}

/**
 * A backup the host deferred because staging it would take the data disk below
 * its headroom floor (hosts/host-agent disk_reclaim.go, dataDiskHeadroomPct).
 * Severity-only mirror of the host's isDataDiskHeadroomDeferral: the host is at
 * the floor, which the cordon and disk alerts already report, and without this
 * every due sandbox on that host would file an 'error' per attempt and trip
 * host_error_spike within a minute.
 *
 * It KEEPS the retry budget on purpose. It must never join the willRetry
 * benignFailure short-circuit in /commands/complete: the exhausted-chain
 * backoff in claimDueBackups (attempts >= max_attempts) is what stops a host
 * at the floor from getting a fresh chain every cycle — the 2026-08-29
 * chain-per-minute storm.
 */
export function isDataDiskHeadroomDeferral(op?: string | null, errorMessage?: string | null): boolean {
  return op === 'sandbox.backup'
    && (errorMessage ?? '').startsWith('backup deferred (data disk headroom below floor): ');
}

/**
 * A host chunk GC that aborted fail-closed because S3 (or the CP) timed out
 * while it was building the live set. Nothing was deleted: an abort is the
 * safe outcome, and the next cas.gc (dispatched on every template delete, plus
 * the host's own 6-hourly run) starts over.
 *
 * Prod 2026-09-27..30: once a night around 00:10-00:30Z, all five hosts'
 * cas.gc spent 8 x 15 s on ONE template manifest, aborted, and paged
 * cmd_failed plus failed_commands; the next run half an hour later succeeded
 * on every host. That is S3 stalling, not the GC failing.
 *
 * Severity-only and narrow: it needs the abort wording AND a network timeout.
 * A missing manifest, an undecodable one, or an empty live set keeps paging.
 * A GC that never recovers is caught by alert-cron's cas_gc_stuck instead.
 * The host mirrors this (isTransientCasGcAbort in gc.go).
 */
const CAS_GC_ABORT = /^cas\.gc: (get manifest \S+ \(abort, fail-closed\)|fetch live-manifest list from CP): /;
const CAS_GC_TRANSIENT = /context deadline exceeded|i\/o timeout|connection reset by peer|TLS handshake timeout|SlowDown/;

export function isTransientCasGcAbort(op?: string | null, errorMessage?: string | null): boolean {
  const msg = errorMessage ?? '';
  return op === 'cas.gc' && CAS_GC_ABORT.test(msg) && CAS_GC_TRANSIENT.test(msg);
}

export const TENANT_RUN_STEP_FAILURE =/while running runtime: exit status/;

/**
 * The tenant's INPUTS were unusable: an image we are not allowed to pull, a tag
 * that does not exist, a git repo we cannot read.
 *
 * 2026-08-08: two builds referencing docker.io/kortix/kortix-sandbox:selfhost-local
 * failed with "requested access to the resource is denied" — a private or absent
 * tag — and paged us. Nothing on our side was wrong: the registries fix from
 * #499 worked, the short name resolved, and Docker Hub answered. We simply are
 * not entitled to that image, and no amount of operator attention changes that.
 *
 * Deliberately NOT the whole bad_image_ref pattern. "did not resolve to an alias"
 * lives in base_image_unusable and means OUR host is missing
 * unqualified-search-registries — that is the #499 outage and it must keep
 * paging loudly. The distinction is who can fix it: the tenant owns their image
 * reference and their credentials; we own the host's registry configuration.
 */
const TENANT_INPUT_UNUSABLE =
  /manifest unknown|name unknown|invalid reference format|repository name must be lowercase|repository .{0,200}?not found|could not read username|invalid username or password|permission denied \(publickey\)/i;

/**
 * The host killed the tenant's `podman build` because it ran past the
 * active-time ceiling (buildio.go buildActiveCeiling, 45 minutes of unpaused
 * work; time the host froze the build for a guest boot is not counted):
 *
 *   podman build: build killed: exceeded active-time ceiling 45m0s (active≈45m3s, wall=46m10s, paused excluded) — treated as hung; signal: killed
 *
 * What ran for those 45 minutes is a RUN step of the tenant's Dockerfile, so it
 * is their step failing, like one that exits non-zero. It was never the
 * tenant's: no attempt was billed, so a Dockerfile that never finishes bought
 * 3 x 45 minutes of build-fleet compute per build start, free, although
 * buildMetering.ts says "a hang is not free either". It is now a tenant fault:
 * the attempt that ends the build is billed like any failed step. It is still
 * RETRIED (not terminal): a step hung on someone else's server (an apt mirror
 * for 45 minutes, prod 2026-08-05, a Kortix build) is exactly what the retry
 * exists for. Prod had no such kill in the 30 days before this change.
 *
 * Two kills with the same words stay ours, retried and free:
 *  - the wall backstop (buildWallCeiling, 90 min). With active below the
 *    ceiling, the build spent that time frozen by the host for guest boots;
 *  - a kill outside `podman build` (the pull, extract and mkfs of
 *    template-from-docker.sh, a git clone, a context extract) ran our tooling.
 *
 * Matched only at the start of the error text, which the host writes. Tenant
 * output can reach the error only as a " — " detail after it, and the logs are
 * not read at all.
 */
const ACTIVE_CEILING_KILL = /^podman build: build killed: exceeded active-time ceiling (\S+) \(active≈(\S+), wall=/;

/** A Go time.Duration as the host prints it (45m0s, 1h2m3s, 59s), in ms; null if it is not one. */
function goDurationMs(s: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(s);
  if (!m || (m[1] == null && m[2] == null && m[3] == null)) return null;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000;
}

export function isTenantBuildTimeout(errorMessage?: string | null): boolean {
  const m = ACTIVE_CEILING_KILL.exec(errorMessage ?? '');
  if (!m) return false;
  const ceiling = goDurationMs(m[1]!), active = goDurationMs(m[2]!);
  return ceiling != null && active != null && active >= ceiling;
}

// The host's own verdict on the tenant's Containerfile (containerfile_refused
// above). Anchored to the start of errorMessage, which the host writes; never
// read from build output, where a tenant's step could print it.
const CONTAINERFILE_REFUSED = /^Containerfile refused( at line \d+)?: /;

// The same for a Railpack build (host-agent build_railpack.go).
const RAILPACK_FAILED = /^Railpack build failed: /;

// And for one that needs more disk than its own store has (own_store_full above).
const OWN_STORE_FULL = /^the build ran out of disk space, of which it can use \d+ GiB: /;

// And for one that needs more memory than a build may use (build_memory above).
const BUILD_MEMORY = /^the build needed more memory than the \d+ GiB a build may use$/;

/**
 * What a build says when its host cannot build an app without a Dockerfile: one that
 * was not rolled yet, or was rolled back. Put in place of the host's own words
 * (hostRefusal), so it is the platform's fault wherever it is judged: not
 * billed, and retried on a host that can.
 */
export const NO_RAILPACK_HOST = 'The host that took this build cannot build an app without a Dockerfile yet';
/** The same of a build that must have a store of its own, on a host that gives none. */
export const NO_OWN_STORE_HOST = 'The host that took this build cannot give it a store of its own';
/** The same of an image that is pulled with a login, on a host that cannot. */
export const NO_LOGIN_HOST = 'The host that took this build cannot pull an image with a login yet';
/** The same of a static site, on a host that cannot keep a folder of a build. */
export const NO_SITE_HOST = 'The host that took this build cannot build a static site yet';
/** And on a host with too little free disk for one. How much it has is not for the tenant to read. */
export const NO_ROOM_HOST = 'The host that took this build has no room for it';
/** And on a host whose builds run in VMs, which cannot start one now (host-agent build_vm_room.go). */
export const NO_VM_HOST = 'The host that took this build cannot run one now, try again';

/**
 * Whether a host refused an app's build because it has no Railpack. The command says
 * the app names no Dockerfile: for one that does, the same words are the tenant's
 * mistake. The second form is an older agent's of a build Railpack was to do, which
 * names a path no source has (api/templates.ts RAILPACK_FENCE).
 */
const hostLacksRailpack = (payload: unknown, errorMessage?: string | null): boolean =>
  (payload as { noDockerfile?: unknown } | null)?.noDockerfile === true
  && /^Containerfile refused: there is no "[^"]*" in the (repository|uploaded context)|^dockerfile "[^"]*this-host-agent-cannot-build/.test(errorMessage ?? '');

/** Whether a build's command is for a static site: of its image, one folder is kept (host-agent build_folder.go) and no template is made. */
export const keepsFolder = (payload: unknown): boolean => typeof (payload as { staticDir?: unknown } | null)?.staticDir === 'string';

/**
 * Why a host refused a build that another host may take, in the words kept of it, or null.
 *
 * An agent older than such stores refuses the path of a build that must have its own
 * (api/templates.ts OWN_STORE_FENCE). It quotes the path resolved, where nothing of the
 * fence may be left, so the whole sentence is what tells. It is never about a path of the
 * tenant's: the API takes none that leaves the source (buildPaths.ts).
 */
export function hostRefusal(payload: unknown, errorMessage?: string | null, buildLogs?: string | null): string | null {
  const said = errorMessage ?? '';
  // Each older agent in its own words. One from before a build had a store of its own gives the whole reference to podman,
  // which quotes it.
  if ((payload as { login?: unknown } | null)?.login === true
    && (/^this host cannot (pull an image with a login|give a build a store of its own)|^only a git or a context build can have a store of its own/.test(said) || `${said}\n${buildLogs ?? ''}`.includes('this-host-agent-cannot-give-a-build-its-own-store'))) return NO_LOGIN_HOST;
  if (/^this host (cannot build in a VM now: |builds in VMs, and cannot do this build)/.test(said)) return NO_VM_HOST;
  if (/^no room on this host for a build: /.test(said)) return NO_ROOM_HOST;
  if ((payload as { store?: unknown } | null)?.store === 'own') {
    if (/^no room on this host for a build with a store of its own: /.test(said)) return NO_ROOM_HOST;
    if (/^this host cannot give a build a store of its own: |^dockerfile ".*" escapes the build context$/.test(said)) return NO_OWN_STORE_HOST;
  }
  // The second form is an older agent's, of the path it was given (api/templates.ts SITE_FOLDER_FENCE).
  if (keepsFolder(payload) && /^this host cannot keep a folder of a build: |^dockerfile ".*" escapes the build context$/.test(said)) return NO_SITE_HOST;
  return hostLacksRailpack(payload, said) ? NO_RAILPACK_HOST : null;
}

// An image that its registry does not give (host-agent registry_login.go; apps/imageLogin.ts loginGone): the
// host's own words, at the start.
const IMAGE_NOT_GIVEN = /^(the registry refused the login for |the registry has no image |the registry is at a private address, |the login for \S+ was removed from the app)/;

// A static site whose folder is not one that can be served (host-agent build_folder.go): missing, over a limit, with a
// secret in it. The host's own words, at the start.
const SITE_REFUSED = /^The site was not published: /;

export function isTenantBuildFault(errorMessage?: string | null, buildLogs?: string | null): boolean {
  const logs = stripEchoedDockerfile(buildLogs ?? '');
  const both = `${errorMessage ?? ''}\n${logs}`;
  // Their RUN step exited non-zero or hung past the active ceiling, their
  // image/repo reference was unusable, the build context they uploaded is not
  // a .tar.gz, the host refused their Containerfile before podman ran, or the
  // build outgrew its own store or the memory a build may use, the registry did not
  // give the image, or the folder it was to publish is no site.
  return TENANT_RUN_STEP_FAILURE.test(both) || LOGIN_WANTED.test(both) || TENANT_INPUT_UNUSABLE.test(both) || BAD_BUILD_CONTEXT.test(both)
    || isTenantBuildTimeout(errorMessage) || CONTAINERFILE_REFUSED.test(errorMessage ?? '') || RAILPACK_FAILED.test(errorMessage ?? '')
    || OWN_STORE_FULL.test(errorMessage ?? '') || IMAGE_NOT_GIVEN.test(errorMessage ?? '') || BUILD_MEMORY.test(errorMessage ?? '')
    || SITE_REFUSED.test(errorMessage ?? '');
}

export function isTerminalBuildFailure(errorMessage?: string | null, buildLogs?: string | null): boolean {
  // A step hung past the active ceiling is retried (isTenantBuildTimeout says why).
  const s = `${errorMessage ?? ''}\n${stripEchoedDockerfile(buildLogs ?? '')}`.toLowerCase();
  return TERMINAL_BUILD_PATTERNS.some((p) => p.re.test(s));
}

/**
 * Terminal because of what was built, not where: it fails the same on every
 * host. Lineage health (buildScheduler.ts) must not hold these against a host.
 * The `host` entries (a failed boot, EPERM, a full disk, our registry config)
 * can be one host's fault and still count.
 */
export function isDeterministicInputFailure(errorMessage?: string | null, buildLogs?: string | null): boolean {
  const s = `${errorMessage ?? ''}\n${stripEchoedDockerfile(buildLogs ?? '')}`.toLowerCase();
  return TERMINAL_BUILD_PATTERNS.some((p) => !p.host && p.re.test(s));
}

/**
 * Is this failed command a BENIGN RACE rather than something an operator should
 * be paged about?
 *
 * A backup is scheduled only for a sandbox that is `running` and not deleted
 * (reconciler.ts §backup: `WHERE state='running' AND deleted_at IS NULL`), but
 * the host executes it moments later — and the box may have been stopped or
 * deleted in between. The host then correctly answers "not running on this
 * host". Nothing is broken: the backup simply has nothing to copy, and the next
 * cycle skips the row entirely because it is no longer running.
 *
 * Measured on prod over 7 days: 26 such failures, and of the sandboxes involved
 * 20 were `deleted` and 5 `stopped` by the time the command ran. So 25 of 26
 * were this race — each one raising a Better Stack error. That is the same
 * disease as the always-on "stuck" badge: an alert that fires on healthy
 * behaviour trains people to ignore the channel.
 *
 * Deliberately NARROW. It matches the backup/stop-shaped "not running" answer
 * only. A failed exec, a failed archive, or a build failure stays an error —
 * those mean a user's request did not happen. This one means a scheduled
 * background copy found its subject already gone, which is the expected end of
 * a sandbox's life.
 */
export function isBenignCommandFailure(op?: string | null, errorMessage?: string | null): boolean {
  // The drive change log is advisory: the block merge and volume.sync still
  // carry every change, so a log apply that failed is never an incident.
  if (op === 'volume.logapply') return true;
  // A prewarm only warms a cache the mount fills on demand anyway (vol/prewarm.ts).
  if (op === 'volume.prewarm') return true;
  // A late index (vol/lateIndex.ts) is retried by its reconciler.
  if (op === 'volume.index') return true;
  // A conversion that failed is reported to whoever asked for it, and started again by them.
  if (op === 'volume.gateway.convert') return true;
  // A redaction that failed is recorded on the redaction and answered to its caller (vol/redact.ts).
  if (op === 'volume.gateway.redact') return true;
  if (!op || !errorMessage) return false;
  const msg = errorMessage.toLowerCase();

  // A CREATE whose sandbox was DELETED while it was still building.
  //
  // create is asynchronous on the host: clone the rootfs, grow it, boot CH. A
  // user (or a test, or an SDK doing create-then-cancel) can DELETE inside that
  // window, and delete removes the jail directory. The next step then fails on a
  // path that no longer exists:
  //
  //   grow rootfs resize2fs 40G: open: No such file or directory while opening
  //   /var/platinum/data/vms/sbx_.../rootfs.ext4
  //
  // Nothing is broken — the sandbox was deliberately destroyed and the work was
  // correctly abandoned. Observed on prod 2026-08-05: three creates deleted
  // within ONE SECOND each raised a failed_start plus a cmd_failed page. Same
  // disease as the backup race below: an alert that fires on healthy behaviour
  // trains people to ignore the channel.
  //
  // Narrow on purpose — it must name the vanished JAIL PATH. A resize2fs that
  // fails for any other reason (ENOSPC, a corrupt fs) is still a real failure
  // that cost a user their sandbox.
  //
  // START IS DELIBERATELY NOT IN THIS LIST, and the reason is worth keeping.
  // A start can fail with the identical "no such file" shape:
  //
  //   read stop-meta: open /var/platinum/data/vms/sbx_.../stop-snap/stop-meta.json:
  //   no such file or directory
  //
  // and it has TWO causes that this function cannot tell apart, because it sees
  // only an op and a string:
  //
  //   BENIGN  prod 2026-09-22 21:36:51 — a box created, stopped, started and
  //           deleted inside four seconds. delete and start were enqueued in the
  //           same second, delete ran first and removed the jail. Nobody wanted
  //           that start.
  //   REAL    prod 2026-09-23 — 12 starts failed with this message in 12 hours
  //           and NOT ONE of their sandboxes was deleted; every one was left
  //           'failed-start'. push_snap was timing out under disk pressure, so
  //           the stop never wrote stop-meta.json at all. Those are customers
  //           who can no longer resume their sandbox.
  //
  // Adding start here would have silenced all twelve. The difference is not in
  // the message, it is in whether the sandbox still exists — so the judgement
  // belongs at the call site that can read deleted_at (see api/hosts.ts), and
  // this function stays honest about what it can actually know.
  if (op === 'sandbox.create' || op === 'sandbox.restore_clone' || op === 'sandbox.fork') {
    if (/no such file or directory/.test(msg) && /\/vms\/sbx_[a-z0-9]+/i.test(msg)) return true;
  }

  // VERSION SKEW during a deploy: the CP asked an un-rolled host for an op it
  // does not implement yet.
  //
  // The CP deploys automatically and hosts roll manually, so the CP legitimately
  // LEADS the fleet ("CP↔host-agent are kept backward-compatible across a
  // deploy, so the CP can lead the hosts safely" — deploy-cp.yml). A brand-new
  // op is the one thing that breaks that: the old agent answers
  // `unknown op: <name>` and any pass that re-enqueues turns a missing
  // optimisation into a failure storm. PROD 2026-08-06: template.materialize
  // shipped in the CP before the host roll and produced ~40 failed commands
  // every 5 minutes, paging continuously, while nothing was actually wrong.
  //
  // Scoped to OPTIMISATION ops on purpose. template.materialize only pre-warms
  // something the create path would otherwise do inline, so a host that cannot
  // do it yet is slower, not broken — no user request failed. An unknown op on
  // a user-facing path would still be a real error, and stays one.
  if (op === 'template.materialize' && /unknown op/.test(msg)) return true;

  // A host roll kills whatever S3 offload was mid-flight and the recovery
  // marks it failed on startup so it terminalizes now; the visibility-timeout
  // reconcile is the same event seen from the control plane's side. Both are
  // retried by design (an archive reverts to 'stopped' and is re-claimed, a
  // backup is re-queued), so a page here wakes someone for a roll they ran.
  // 2026-09-16 23:56 CEST: 77 of these from one host's roll paged as errors.
  if ((op === 'sandbox.archive' || op === 'sandbox.backup')
    && (/host-agent restarted mid-op/.test(msg) || /past visibility_timeout/.test(msg))) return true;

  // VOLUME REFUSALS the user caused and was already told about.
  //
  // A pull or detach while a process in the guest holds a file (or its cwd)
  // under the mount answers volume_busy with the holders; a commit on a
  // read-only mount answers read_only_mount; a guest built before volumes
  // answers template_lacks_volume_support. Each one is returned to the caller
  // as a typed API error with the fix in it, and nothing on the host is wrong.
  // prod 2026-09-25: the first user test of the busy case paged cmd_failed.
  //
  // mount_gone: the mount's sandbox stopped or was deleted, or the mount was
  // detached, while the op waited; the close committed what it held.
  //
  // mount_path_in_use / mount_path_not_directory / mount_path_invalid: the
  // guest refused the mount path the caller chose (another volume already
  // sits there, it is a file, or it is not a usable path). The caller gets a
  // 409/400 naming the path; prod 2026-10-09 21:36 paged on one of these.
  //
  // sub_path_too_large: a host before the folder cap left mounts reported a
  // folder over its old limit (a volume.gateway.subimage result).
  //
  // Narrow on purpose: only these codes, only on volume ops. commit_failed and
  // anything else a volume op reports is still a real failure.
  //
  // template_lacks_shared_volume_support: a share attach to a guest whose
  // agent predates shared volumes (vol/sharedfs.ts GUEST_LACKS_SHARE); a host
  // before the code sent the guest's raw answer, 'unknown op'. The caller gets
  // the fix and the CP refuses that sandbox's next attach up front.
  if (op === 'volume.share.attach' && /^guest vol_share_mount: unknown op\b/.test(msg)) return true;
  if (op.startsWith('volume.')
    && /^(volume_busy|read_only_mount|template_lacks_volume_support|template_lacks_shared_volume_support|not_a_volume|sandbox_not_running|mount_gone|mount_path_in_use|mount_path_not_directory|mount_path_invalid|sub_path_too_large)\b/.test(msg)) return true;

  // The same refusal at create time: a sandbox created WITH a volume on such a
  // template fails its create, and that one refusal was filed twice as paging
  // errors (cmd_failed and failed_start, prod 2026-09-25 07:28). The caller
  // sees the failed-start with the fix in it, the CP records the template's
  // caps and answers the next create 409 up front, and the host agent already
  // treats it as tenant input (isTemplateVolumeRefusal). Create is the only
  // boot op that returns it; a later boot of an existing sandbox keeps running.
  if (op === 'sandbox.create' && /^template_lacks_volume_support\b/.test(msg)) return true;

  // Only the background-copy ops: a user never waits on these.
  // EGRESS POLICY loses the same race as backup, for the same reason.
  //
  // The CP enqueues sandbox.egress_policy against a box it just saw running; the
  // host executes moments later and the box has stopped, moved, or been deleted
  // in between. The host answers correctly — "not running on this host" — and
  // nothing is broken: the policy is re-applied from the stored metadata on the
  // next start (see the note above applyEgressPolicyToTap, which exists because
  // teardownTAP drops the per-sandbox nft chain).
  //
  // 2026-08-12: this raised BOTH a captureErr page and a cmd_failed host event
  // for a single stopped sandbox. The backup arm of this predicate had covered
  // the identical message since it was written; egress_policy simply was not in
  // the list, so the same race paged on one op and was silent on the other.
  // A live disk grow the guest cannot take is final for that box (diskGrow.ts
  // stops asking), and one whose box stopped first is the same race as above.
  if (op === 'sandbox.grow_disk' && (msg.startsWith('grow_disk unsupported: ') || msg.startsWith('grow_disk later: '))) return true;
  // A live resize the VM cannot take is answered by /resize's stop-and-resize
  // fallback, a busy one by the caller's retry (liveResize.ts).
  if (op === 'sandbox.resize_live' && (msg.startsWith('resize_live unsupported: ') || msg.startsWith('resize_live busy: '))) return true;
  if (op !== 'sandbox.backup' && op !== 'sandbox.egress_policy' && op !== 'sandbox.grow_disk' && op !== 'sandbox.resize_live') return false;
  return /not running on this host|no api\.sock|sandbox .* not running/.test(msg);
}

/** Volume ops that act on a running sandbox's live mount. */
/**
 * An attach of a mount its caller marked required: false (volume.mount,
 * volume.share.attach). Its failure is a state the caller sees, not an
 * incident: the mount is held pending with the failure's code and attached
 * again with backoff (vol/optionalMounts.ts). Filed warn (cmd_failed_benign),
 * so one broken folder does not page once per retry. The host-agent mirrors it
 * (buildfault.go isOptionalVolumeAttach).
 */
export function isOptionalMountAttach(op?: string | null, payload?: unknown): boolean {
  const p = (payload ?? {}) as Record<string, any>;
  if (op === 'volume.mount') return p.mount?.optional === true;
  if (op === 'volume.share.attach') return p.optional === true;
  return false;
}

export const VOL_OPS_ON_A_LIVE_MOUNT = new Set(['volume.sync', 'volume.pull', 'volume.commit', 'volume.mount']);

/**
 * A drive sync, pull, commit or hot attach whose sandbox was deleted or left
 * 'running' before the host answered (`sandbox` is its row, null when gone).
 * The stop or delete closed the mount and committed what it held, so the
 * op's failure is the expected end of its sandbox, not an incident. Detach is
 * not here: its failed final commit is data still on the host, which
 * vol_unflushed reports. The host's mirror is isVolumeSubjectGone.
 */
export function isVolOpOfEndedSandbox(op: string | null | undefined, sandbox: { state: string; deletedAt: Date | null } | null | undefined): boolean {
  if (!op || !VOL_OPS_ON_A_LIVE_MOUNT.has(op) || sandbox === undefined) return false;
  return sandbox === null || sandbox.deletedAt != null || sandbox.state !== 'running';
}

/**
 * The host refused a delete because another command still owns that sandbox, or
 * because its VM has not ended yet: the host goes on ending that one itself.
 * This is expected safety behaviour, but it is intentionally NOT part of
 * isBenignCommandFailure: callers use that predicate to suppress retries for a
 * subject that has already gone away. A deferred delete still needs delivery
 * after the earlier command drains; this function is observability-only.
 */
/**
 * The vanished-jail SHAPE for a resume, and nothing more. A true answer means
 * only "the jail this start needed is gone" — which is benign when the sandbox
 * was deleted and a real lost-resume when it was not. The caller MUST establish
 * which; on its own this is not permission to stay silent. Split out of
 * isBenignCommandFailure after that distinction cost twelve silenced failures.
 */
export function isVanishedJailResume(op?: string | null, errorMessage?: string | null): boolean {
  const msg = errorMessage ?? '';
  if (!msg) return false;
  if (op !== 'sandbox.start' && op !== 'sandbox.resume') return false;
  return /no such file or directory/.test(msg) && /\/vms\/sbx_[a-z0-9]+/i.test(msg);
}

export function isDeferredDeleteFailure(op?: string | null, errorMessage?: string | null): boolean {
  return (op === 'sandbox.delete'
    && /deferred: another command is still executing|deferred: its VM has not ended/i.test(errorMessage ?? ''))
    || (op === 'template.evict' && (errorMessage ?? '').includes('template.evict deferred: materialize in flight'));
}

/**
 * A template.evict the host reports done after waiting for a CAS materialization
 * that was writing its directory (flags.template_eviction_serialized, KRTX-4556):
 * how long it waited and the template dir. null for any other command, or for an
 * eviction whose directory was idle (the host reports no deferredMs then).
 */
export function templateEvictDeferral(op?: string | null, result?: unknown): { deferredMs: number; name: string } | null {
  if (op !== 'template.evict' || !result || typeof result !== 'object') return null;
  const { deferredMs, evicted } = result as { deferredMs?: unknown; evicted?: unknown };
  if (typeof deferredMs !== 'number' || !Number.isFinite(deferredMs) || deferredMs <= 0) return null;
  return { deferredMs: Math.max(1, Math.round(deferredMs)), name: typeof evicted === 'string' ? evicted : '' };
}

/**
 * A gateway merge that lost the race for head. completeMerge (vol/commits.ts)
 * answers 409 only after it has requeued the jobs and dispatched them again,
 * so the failure is an optimistic retry already under way, not a fault. A
 * merge that never lands is vol_merge_backlog's to report. Severity-only, like
 * isDeferredDeleteFailure; the host's mirror is the merge arm of
 * isDeferredNotFailed. pageGateMirror.test.ts pins this text in all three
 * places (here, the throw, and the host), so a reworded 409 cannot page again.
 */
const MERGE_REQUEUED_CONFLICT = 'the head moved while the merge ran; the jobs were requeued';
export function isRequeuedMergeConflict(op?: string | null, errorMessage?: string | null): boolean {
  return op === 'volume.gateway.merge' && (errorMessage ?? '').includes(MERGE_REQUEUED_CONFLICT);
}

/** Most of a build's output kept in templates.build_logs, and most of a log a host sends when it ends. */
export const BUILD_LOG_WINDOW = 32 * 1024;
/** The first line of a log that has lost its beginning (host-agent templates.go). */
export const BUILD_LOG_CUT = '…(truncated)…\n';
/** How a line begins that the control plane adds at the end of an ended build's log: why it failed, or who ended it. */
export const BUILD_LOG_NOTE = /(?<![^\n])\[(?:build failed|cancel|reconcile|ratify)[\]: ]/g;

// What a template's build_logs column must contain after a build COMPLETES.
//
// `templates` has no error_message column, so build_logs is the ONLY channel the
// dashboard, the API and the customer have for "why did this fail". The previous
// inline expression was `result.buildLogs ?? errorMessage`, and `??` treats an
// EMPTY STRING as present — so a failure that produced no output persisted a
// BLANK reason and surfaced as a bare "Build failed". That is the opaque failure
// Kortix hit 129 times in 14 days; on our side 5 failed templates in the same
// window have a zero-length build_logs.
//
// Rules:
//   - success            → the log as produced (null when there is none)
//   - failure + log      → log, then the error appended (the tail says WHERE, the
//                          message says WHAT — both are useful, neither is enough)
//   - failure, no log    → the error alone
//   - failure, nothing   → a sentence that still tells an operator where to look
// A failed template can therefore never again reach a customer with no reason.
//
// A log the host cut says so in its first line, but not when podman failed: that
// one is only its last BUILD_LOG_WINDOW bytes. It is marked here, where its length
// is still what the host sent. A whole one of that length begins with the host's
// own heading.
export function buildLogsForCompletion(
  isDone: boolean,
  rawBuildLogs?: unknown,
  errorMessage?: string | null,
): string | null {
  const sent = typeof rawBuildLogs === 'string' ? rawBuildLogs : '';
  const cut = Buffer.byteLength(sent) >= BUILD_LOG_WINDOW && !sent.startsWith(BUILD_LOG_CUT) && !sent.startsWith('---- ');
  const raw = cut ? BUILD_LOG_CUT + sent : sent;
  if (isDone) return raw || null;
  const reason = (errorMessage ?? '').trim()
    || 'build failed with no error message and no output — check the host agent journal for this command id';
  return raw.trim() ? `${raw.replace(/\s+$/, '')}\n\n[build failed] ${reason}` : `[build failed] ${reason}`;
}
