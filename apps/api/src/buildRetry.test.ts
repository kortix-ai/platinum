// Regression guard for classified build auto-retry (2026-07-24 incident).
//
// Fixtures are REAL failing build_logs tails pulled from prod that day — so this test
// pins the classifier to the actual failures it must handle, not invented strings.
// If someone reverts BUILD_MAX_ATTEMPTS to 1 or loosens the classifier, the 18.9%
// customer-visible build-failure rate returns; these assertions catch that.

import { test, expect } from 'bun:test';
import { BUILD_MAX_ATTEMPTS, isBuildOp, isTerminalBuildFailure } from './buildRetry';

test('build retry budget is >1 (never silently reverts to no-retry)', () => {
  expect(BUILD_MAX_ATTEMPTS).toBeGreaterThan(1);
});

test('isBuildOp matches only podman image builds', () => {
  for (const op of ['template.build_from_image', 'template.build_from_spec', 'template.build_from_context', 'template.build_from_git'])
    expect(isBuildOp(op)).toBe(true);
  for (const op of ['template.patch', 'template.build_cancel', 'template.chunkify', 'sandbox.create', 'sandbox.exec', undefined, null, ''])
    expect(isBuildOp(op as any)).toBe(false);
});

// ── TRANSIENT (must RETRY) — the ~90% that succeed on a rerun ────────────────────────
const TRANSIENT: Array<[string, string]> = [
  ['uv/python install (net)',
    `/tmp/uv.tar.gz: OK\nError: building at STEP "RUN case ... uv python install --default 3.12.13 ... version_info[:3] == (3, 12, 13)'": while running runtime: exit status 1`],
  ['git warm-repo bake (kortix staging git blip, exit 128)',
    `git -C /workspace remote set-url origin 'https://staging-api.kortix.com/v1/git/747db27f.git' && echo "warm-repo: baked $(git -C /workspace rev-parse HEAD) on main"": while running runtime: exit status 128`],
  ['apt fetch (net)',
    `Get:6 http://archive.ubuntu.com/ubuntu noble InRelease [256 kB]\nIgn:6 http://archive.ubuntu.com/ubuntu noble InRelease\nErr:6 Failed to fetch ... Connection timed out`],
  ['apt Hash Sum mismatch (net)',
    `E: Failed to fetch ... Hash Sum mismatch\nError: building at STEP "RUN apt-get update": while running runtime: exit status 100`],
  ['DNS',    `curl: (6) Could not resolve host: github.com\nexit status 6`],
  ['registry pull TLS',  `Error: pulling image: net/http: TLS handshake timeout`],
  ['cgroup EBUSY (belt-and-suspenders — already fixed at host level)',
    `/sys/fs/cgroup/pt-builds.slice/cgroup.procs: Device or resource busy\n: exit status 1`],
  ['container killed (cross-kill class)', `container exited on killed\nError: building at STEP "RUN apt-get install": exit status 1`],
  ['host rolled mid-build (retryable marker finally acts)',
    `[host-agent] host-agent restarted mid-op — the build was killed by the roll; marked failed on startup (retryable)`],
  ['unknown generic non-zero — default is RETRY, not fail',
    `Error: building at STEP "RUN ./configure && make": while running runtime: exit status 2`],
  ['empty logs (host restart before capture)', ``],
];
for (const [name, logs] of TRANSIENT) {
  test(`transient → RETRY: ${name}`, () => {
    expect(isTerminalBuildFailure('template build failed: podman build: exit status 1', logs)).toBe(false);
  });
}

// ── TERMINAL (must NOT retry) — same inputs fail again ───────────────────────────────
const TERMINAL: Array<[string, string, string]> = [
  ['invalid image reference (user typo python:3-13:slim)',
    'template build failed', 'Pulling image docker.io/library/python:3-13:slim via podman\nError: invalid reference format'],
  ['rm-EPERM: non-root USER rm of root file in sticky /tmp',
    'template build failed', `rm: cannot remove '/tmp/kortix-warm-repo-git.tar': Operation not permitted\nError: building at STEP "RUN rm -rf ...": while running runtime: exit status 1`],
  ['boot-test failure (rootfs built but won\'t boot)',
    'template built but failed boot test: guest did not reach vsock-ready', `...\n\n[boot-test] FAILED: template failed boot test after 3 attempts`],
  ['disk full', 'template build failed', `write /rootfs.ext4: no space left on device\nexit status 1`],
  ['unauthorized base image', 'template build failed', `Error: initializing source: unauthorized: authentication required`],
];
for (const [name, err, logs] of TERMINAL) {
  test(`terminal → NO retry: ${name}`, () => {
    expect(isTerminalBuildFailure(err, logs)).toBe(true);
  });
}

test('classifier reads the errorMessage too, not just logs (boot-test reason lands in errMsg)', () => {
  expect(isTerminalBuildFailure('template built but failed boot test: ...', null)).toBe(true);
  expect(isTerminalBuildFailure(null, null)).toBe(false); // no signal → transient (retry)
});
