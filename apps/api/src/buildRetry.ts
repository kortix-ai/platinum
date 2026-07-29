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
export function isTerminalBuildFailure(errorMessage?: string | null, buildLogs?: string | null): boolean {
  const s = `${errorMessage ?? ''}\n${buildLogs ?? ''}`.toLowerCase();
  return (
    // Rootfs built but won't boot. The host ALREADY retries the boot internally
    // (bootTestAttempts in boottest.go) before declaring this, so it's almost always
    // a real rootfs defect — rebuilding the whole image to re-boot-test is wasteful.
    /failed boot test|\[boot-test\] failed/.test(s) ||
    // Malformed / non-existent / unauthorized image reference — a user typo or a bad
    // pin (e.g. "python:3-13:slim" → invalid reference format). A rerun can't fix it.
    /invalid reference format|manifest unknown|name unknown|unauthorized: authentication required|requested access to the resource is denied|repository name must be lowercase/.test(s) ||
    // Deterministic Dockerfile/permission bug: a non-root USER rm-ing a root-owned file
    // in sticky /tmp is EPERM every time (the 2026-07-24 rm-EPERM bucket); a tripped
    // arch guard is deterministic too.
    /operation not permitted|unsupported architecture|unsupported .* arch/.test(s) ||
    // Disk full: the SAME host will fail the rerun immediately — this needs operator
    // GC or a different host, not a blind retry against the same full disk.
    /no space left on device|enospc/.test(s) ||
    // The SOURCE REPO doesn't exist / won't authenticate. Measured on prod
    // 2026-07-25: every one of the 10 git-clone build failures in 14 days was
    // `remote: Repository not found.` from the warm-repo bake step cloning the
    // caller's own git endpoint. A missing repo is missing on attempt 3 too, so
    // the denylist default (retry) burned ~20 extra builds — 6-9 minutes of
    // build capacity each — and delayed the real signal by two more attempts.
    // Deliberately anchored on git's own wording so a NETWORK blip against the
    // same endpoint ("Could not resolve host", "Connection timed out", 503)
    // still retries: those are transient, a 404 is not.
    /repository not found|could not read username|authentication failed|access denied|permission denied \(publickey\)|invalid username or password/.test(s)
  );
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
  if (!op || !errorMessage) return false;
  const msg = errorMessage.toLowerCase();
  // Only the background-copy ops: a user never waits on these.
  if (op !== 'sandbox.backup') return false;
  return /not running on this host|no api\.sock|sandbox .* not running/.test(msg);
}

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
export function buildLogsForCompletion(
  isDone: boolean,
  rawBuildLogs?: unknown,
  errorMessage?: string | null,
): string | null {
  const raw = typeof rawBuildLogs === 'string' ? rawBuildLogs : '';
  if (isDone) return raw || null;
  const reason = (errorMessage ?? '').trim()
    || 'build failed with no error message and no output — check the host agent journal for this command id';
  return raw.trim() ? `${raw.replace(/\s+$/, '')}\n\n[build failed] ${reason}` : `[build failed] ${reason}`;
}
