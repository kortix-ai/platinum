// Regression guard for classified build auto-retry (2026-07-24 incident).
//
// Fixtures are REAL failing build_logs tails pulled from prod that day — so this test
// pins the classifier to the actual failures it must handle, not invented strings.
// If someone reverts BUILD_MAX_ATTEMPTS to 1 or loosens the classifier, the 18.9%
// customer-visible build-failure rate returns; these assertions catch that.

import { test, expect, describe } from 'bun:test';
import { BUILD_MAX_ATTEMPTS, LOGIN_WANTED, isBuildOp, isTerminalBuildFailure, buildLogsForCompletion, TERMINAL_BUILD_PATTERNS, isTenantBuildFault, TENANT_RUN_STEP_FAILURE , isBenignCommandFailure, isDataDiskHeadroomDeferral, isTransientCasGcAbort, isDeterministicInputFailure, hostRefusal, NO_OWN_STORE_HOST, NO_RAILPACK_HOST, NO_ROOM_HOST, NO_SITE_HOST, NO_VM_HOST } from './buildRetry';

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
  ['an image behind a login', 'template build failed: exit status 125', 'Error: initializing source docker://r.example.com/acme/web:1: reading manifest 1 in r.example.com/acme/web: authentication required'],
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

// ── build_logs is the only "why did it fail" channel ────────────────────────
// Regression guard for the opaque-failure bug: `result.buildLogs ?? errorMessage`
// let an EMPTY-STRING log win over a real error message, so failed templates
// reached customers as a bare "Build failed" with no detail (5 such rows in 14
// days on our side; 129 on Kortix's).
describe('buildLogsForCompletion', () => {
  test('failure with NO logs still carries the error message', () => {
    const out = buildLogsForCompletion(false, '', 'podman build: exit status 1');
    expect(out).toContain('podman build: exit status 1');
    expect(out!.trim().length).toBeGreaterThan(0);
  });

  test('empty string does not win over the error (the actual bug)', () => {
    // `'' ?? msg` === '' — the exact expression that shipped.
    expect(buildLogsForCompletion(false, '', 'boom')).not.toBe('');
  });

  test('failure with logs keeps the tail AND appends the error', () => {
    const out = buildLogsForCompletion(false, 'STEP 12/31: RUN apt-get install\nE: Unable to fetch', 'exit status 100');
    expect(out).toContain('E: Unable to fetch');   // where it died
    expect(out).toContain('exit status 100');      // what died
  });

  test('failure with neither still tells an operator where to look', () => {
    const out = buildLogsForCompletion(false, undefined, null);
    expect(out).toContain('no error message and no output');
    expect(out).toContain('host agent journal');
  });

  test('a log as long as the most a host sends is marked as cut, once; a shorter one, or one with its heading, never', () => {
    const full = 'x'.repeat(32 * 1024);
    for (const done of [true, false]) {
      expect(buildLogsForCompletion(done, full, 'boom')).toStartWith('…(truncated)…\nxxx');
      expect(buildLogsForCompletion(done, `…(truncated)…\n${full}`, 'boom')).toStartWith('…(truncated)…\nxxx');
      expect(buildLogsForCompletion(done, full.slice(1), 'boom')).toStartWith('xxx');
      expect(buildLogsForCompletion(done, `---- podman build ----\n${full}`, 'boom')).toStartWith('---- podman');
    }
  });

  test('success passes the log through untouched, null when empty', () => {
    expect(buildLogsForCompletion(true, 'built ok')).toBe('built ok');
    expect(buildLogsForCompletion(true, '')).toBeNull();
  });

  test('a failed build can NEVER produce an empty reason', () => {
    for (const logs of ['', '   ', '\n\n', undefined, null, 42 as unknown]) {
      for (const err of ['', '   ', null, undefined, 'real error']) {
        const out = buildLogsForCompletion(false, logs, err as string | null);
        expect(out).not.toBeNull();
        expect(out!.trim().length).toBeGreaterThan(10);
      }
    }
  });
});

// ── permanent git failures must fail FAST ──────────────────────────────────
// Every git-clone build failure on prod in 14 days was `remote: Repository not
// found.` — a repo that does not exist is still missing on attempt 3, so the
// retry default burned ~20 builds (6-9 min each) and delayed the real signal.
describe('git source failures', () => {
  test('Repository not found is terminal — no retry', () => {
    expect(isTerminalBuildFailure('podman build: exit status 128',
      "STEP 9/31: RUN git clone 'https://api.example/v1/git/abc.git'\nremote: Repository not found.\nfatal: repository not found")).toBe(true);
  });

  test('auth failures are terminal — a credential does not fix itself', () => {
    expect(isTerminalBuildFailure(null, 'fatal: Authentication failed for https://git.example/x.git')).toBe(true);
    expect(isTerminalBuildFailure(null, "fatal: could not read Username for 'https://git.example': No such device")).toBe(true);
  });

  test('but a NETWORK blip against the same endpoint still retries', () => {
    expect(isTerminalBuildFailure(null, "fatal: unable to access 'https://git.example/x.git': Could not resolve host: git.example")).toBe(false);
    expect(isTerminalBuildFailure(null, "fatal: unable to access 'https://git.example/x.git': Connection timed out")).toBe(false);
    expect(isTerminalBuildFailure(null, 'error: RPC failed; HTTP 503 curl 22')).toBe(false);
  });
});

// ── Deterministic Dockerfile failures must not be retried ──────────────────
//
// 2026-07-29: a customer's meta-template build failed on a heredoc COPY —
//
//   Error: building at STEP "COPY --chown=kortix:kortix <<'KORTIX_META_AGENT_GUIDE' /workspace/AGENTS.md":
//   checking on sources under "…/ctx": copier: stat: "/<<KORTIX_META_AGENT_GUIDE": no such file or directory
//
// buildah 1.33 cannot parse heredocs, so it looked for a literal file named
// `<<TAG`. Identical on every attempt, but `podman build: exit status 125` fell
// through to the retry default: three ~9-minute attempts, then "build failed"
// with no reason. Heredocs are expanded before the build now (heredoc.go); this
// makes sure the whole missing-COPY-source CLASS costs one attempt, not three.

describe('deterministic Dockerfile failures are terminal', () => {
  const PROD_HEREDOC_LOG =
    `Error: building at STEP "COPY --chown=kortix:kortix <<'KORTIX_META_AGENT_GUIDE' /workspace/AGENTS.md": ` +
    `checking on sources under "/var/platinum/data/build-tmp/aec-ctx-2414825949/ctx": ` +
    `copier: stat: "/<<KORTIX_META_AGENT_GUIDE": no such file or directory`;

  test('THE PROD CASE: the heredoc COPY failure is terminal', () => {
    expect(isTerminalBuildFailure('podman build: exit status 125', PROD_HEREDOC_LOG)).toBe(true);
  });

  test('any missing COPY source is terminal — same context every attempt', () => {
    expect(isTerminalBuildFailure(null,
      'copier: stat: "/app/missing.txt": no such file or directory')).toBe(true);
  });

  test('unparseable Containerfile syntax is terminal', () => {
    expect(isTerminalBuildFailure(null, 'Error: dockerfile parse error line 4: unknown instruction: COPYY')).toBe(true);
    expect(isTerminalBuildFailure(null, 'Error: unknown flag: --chmodd')).toBe(true);
  });

  // The narrow anchor matters: "no such file or directory" on its own is common
  // inside RUN steps, where a rerun genuinely can help (a mirror that dropped a
  // file, a partially-fetched cache). Broadening it would turn transient build
  // failures terminal and remove the retry that #217 added.
  test('a bare no-such-file inside a RUN step still RETRIES', () => {
    expect(isTerminalBuildFailure('podman build: exit status 1',
      'STEP 5/9: RUN ./configure\n./configure: line 2: ./deps.sh: No such file or directory')).toBe(false);
  });

  test('exit 125 on its own is still transient — it is a podman-level code', () => {
    // 125 means "podman itself failed", which covers genuinely transient causes
    // (cgroup EBUSY, netavark races). Only the LOG makes it terminal.
    expect(isTerminalBuildFailure('podman build: exit status 125', 'STEP 3/9: RUN apt-get update\nConnection reset by peer')).toBe(false);
  });
});

// ── Deterministic build failures measured on prod, not invented ──────────────
//
// Every string below is a VERBATIM line from a real failed build on prod,
// pulled from templates.build_logs across 21 days (48 failures). Of those, 30
// were retried three times; classifying the whole corpus by true cause gave:
//
//     18  already terminal
//     11  cgroup-kill — the #189 bug, last seen 07-23, correctly retried
//      7  unclassified (5 had EMPTY logs — wedged builds; 2 generic npm/node)
//      6  DETERMINISTIC but retried  ← this block
//      6  genuinely transient (network, agent roll) — must KEEP retrying
//
// Six failures burned three ~6-9 minute attempts each to re-learn a fact that
// could not change between attempts: a customer waited ~20 minutes to be told
// their image name was a typo. Nothing here is a guess about what MIGHT be
// deterministic — each pattern is anchored on wording that only appears when
// the input itself is wrong.

describe('deterministic failures measured on the prod corpus', () => {
  test('an unqualified image name cannot resolve on a retry', () => {
    // `FROM python312` — no registry, no tag. The registries.conf on the host
    // is identical next attempt, so this is settled on the first try.
    expect(isTerminalBuildFailure(null,
      'Error: creating build container: short-name "python312" did not resolve to an alias and no unqualified-search registries are defined in "/etc/containers/registries.conf"'
    )).toBe(true);
  });

  test('an OCI artifact that is not a runnable image stays not-an-image', () => {
    // `FROM docker.io/ai/qwen3` — an AI model artifact, not a container image.
    expect(isTerminalBuildFailure(null,
      'Error: parsing image configuration: unsupported image-specific operation on artifact with type "application/vnd.docker.ai.model.config.v0.1+json"'
    )).toBe(true);
  });

  test('an ESM export mismatch is a property of the pinned versions', () => {
    // pi-coding-agent@0.80.6 importing a binding pi-ai@0.80.6 does not export.
    // Both versions are pinned in the Dockerfile, so every attempt re-resolves
    // to the same two packages and fails identically.
    expect(isTerminalBuildFailure(null,
      "SyntaxError: The requested module '@earendil-works/pi-ai/oauth' does not provide an export named 'getOAuthApiKey'"
    )).toBe(true);
  });

  test('pip cannot uninstall a distro-managed package on any attempt', () => {
    // The base image ships numpy via apt, so pip has no RECORD to remove. The
    // base image is the same next attempt.
    expect(isTerminalBuildFailure(null,
      'ERROR: Cannot uninstall numpy 1.26.4, RECORD file not found. Hint: The package was installed by debian.'
    )).toBe(true);
  });

  // ── The other half of the job: these MUST still retry ──────────────────────
  //
  // Every one of these is also a verbatim prod line. Turning any of them
  // terminal would undo #217 and make a customer re-run a build that would
  // have succeeded on its own.

  test('a killed container still retries — that was #189, not user error', () => {
    // 11 of the 48 failures. A cgroup-v2 placement bug on our side, fixed in
    // #189 and unseen since 07-23. Retrying was the right behaviour.
    expect(isTerminalBuildFailure(null,
      'Building format(s) --all.\nThis may take some time... container exited on killed'
    )).toBe(false);
  });

  test('a failed download still retries — the network can differ next attempt', () => {
    expect(isTerminalBuildFailure(null,
      'error: Failed to download bun from "https://github.com/oven-sh/bun/releases/latest/download/bun-linux-x64.zip"'
    )).toBe(false);
  });

  test('a build interrupted by our own deploy still retries', () => {
    expect(isTerminalBuildFailure(null,
      '[build interrupted: host-agent restarted (deploy roll) mid-build — retry]'
    )).toBe(false);
  });

  test('a generic npm failure still retries — registry flakes are real', () => {
    // Deliberately NOT classified: `npm ERR!` covers both a 503 from the
    // registry and a genuine version conflict, and we cannot tell them apart
    // from the log. Retrying the ambiguous case is the safe direction.
    expect(isTerminalBuildFailure(null,
      'npm ERR! A complete log of this run can be found in:\nnpm ERR!     /root/.npm/_logs/2026-07-23T22_16_04_920Z-debug-0.log'
    )).toBe(false);
  });

  test('an empty log never classifies as terminal', () => {
    // 5 of the 48 had no logs at all (wedged builds terminalized by the
    // reconciler). Guessing from nothing would be the worst kind of wrong.
    expect(isTerminalBuildFailure(null, '')).toBe(false);
    expect(isTerminalBuildFailure(null, null)).toBe(false);
  });
});

// ── echoed Dockerfile source must not decide retryability (prod 2026-08-05) ──
//
// The builder prints each instruction before running it:
//   STEP 8/39: RUN case "$(uname -m)" in x86_64) ... ;; *) echo "unsupported uv
//   architecture: $(uname -m)" >&2; exit 1 ;; esac
// That `*)` arm never ran — the architecture was fine and the build continued for
// another 31 steps. But the denylist substring-matched the whole log, so a
// Kortix build that hung 45 minutes on an apt stall reaching archive.ubuntu.com
// (textbook transient) was marked terminal and never retried.
describe('a Dockerfile that mentions a terminal phrase is still retryable', () => {
  const HUNG = 'podman build: build killed: exceeded active-time ceiling 45m0s '
    + '(active≈45m0s, wall=45m0s, paused excluded) — treated as hung; signal: killed';

  test('the verbatim production case is NOT terminal', () => {
    const logs = [
      'STEP 7/39: USER kortix',
      'STEP 8/39: RUN case "$(uname -m)" in       x86_64) uv_arch=x86_64 ;;'
        + '       *) echo "unsupported uv architecture: $(uname -m)" >&2; exit 1 ;;     esac',
      'Get:1 http://archive.ubuntu.com/ubuntu jammy InRelease [270 kB]',
      'Ign:1 http://archive.ubuntu.com/ubuntu jammy InRelease',
    ].join('\n');
    expect(isTerminalBuildFailure(HUNG, logs)).toBe(false);
  });

  test('every denylist phrase is ignored when it appears only in an echoed STEP', () => {
    // A defensive Dockerfile can legitimately contain any of these strings.
    for (const phrase of [
      'no space left on device',
      'operation not permitted',
      'unsupported architecture',
      'repository not found',
      'permission denied (publickey)',
      'dockerfile parse error',
    ]) {
      const logs = `STEP 3/12: RUN echo "${phrase}" >&2 && exit 1\nsome real output\n`;
      expect(isTerminalBuildFailure(HUNG, logs)).toBe(false);
    }
  });

  test('the SAME phrase in real builder OUTPUT is still terminal', () => {
    // The line this must not cross: stripping echoes must not blind us to an
    // actual deterministic failure.
    expect(isTerminalBuildFailure(null,
      'STEP 3/12: RUN dd if=/dev/zero of=/big\nerror: no space left on device')).toBe(true);
    expect(isTerminalBuildFailure(null,
      'STEP 4/12: RUN rm -rf /tmp/x\nrm: cannot remove: operation not permitted')).toBe(true);
  });

  test('an errorMessage is always honoured, echoes or not', () => {
    // errorMessage is the builder's own verdict, never Dockerfile text.
    expect(isTerminalBuildFailure('podman build: no space left on device',
      'STEP 1/2: RUN echo hi')).toBe(true);
  });
});

// ── a step that hangs past the active ceiling is the tenant's step failing ───
//
// The host kills a build after 45 minutes of unpaused work (buildio.go
// buildActiveCeiling). That kill was never a tenant fault, so no attempt was
// billed: 3 x 45 minutes of build-fleet compute per build start for a
// Dockerfile that never finishes. It stays retried (an apt mirror stall is the
// case the retry exists for); the attempt that ends the build bills. Same text, two kills that
// are still ours: the 90-minute wall backstop (the host froze the build for
// guest boots) and a kill of our own tooling outside `podman build`.
describe('a podman build killed at the active-time ceiling', () => {
  const kill = (active: string, wall: string, step = 'podman build') =>
    `${step}: build killed: exceeded active-time ceiling 45m0s (active≈${active}, wall=${wall}, paused excluded) — treated as hung; signal: killed`;
  const HUNG = kill('45m0s', '45m0s');   // the production text, 2026-08-05
  const APT = 'STEP 1/2: RUN apt-get update\nGet:1 http://archive.ubuntu.com/ubuntu jammy InRelease';

  test('is the tenant\'s (the attempt that ends the build is billed) and still retried, for the apt-stall case', () => {
    for (const msg of [HUNG, kill('45m3s', '46m10s'), kill('1h0m5s', '1h31m0s'),
      `${kill('45m4s', '45m9s')} — Error: building at STEP "RUN ./run-forever.sh"`]) {
      expect(isTerminalBuildFailure(msg, APT), msg).toBe(false);
      expect(isTenantBuildFault(msg, APT), msg).toBe(true);
      expect(isTenantBuildFault(msg, null), msg).toBe(true);
    }
  });

  test('the wall backstop with active time under the ceiling stays ours: retried, free', () => {
    for (const msg of [kill('20m4s', '1h30m5s'), kill('44m59s', '1h30m1s')]) {
      expect(isTerminalBuildFailure(msg, APT), msg).toBe(false);
      expect(isTenantBuildFault(msg, APT), msg).toBe(false);
    }
  });

  test('a kill of our tooling outside podman build stays ours', () => {
    for (const step of ['template build failed', 'rootfs build', 'extract build context', 'nixpacks generate',
      'git clone failed (private repo without/with a bad token, or ref missing)']) {
      const msg = kill('45m2s', '45m9s', step);
      expect(isTerminalBuildFailure(msg, ''), step).toBe(false);
      expect(isTenantBuildFault(msg, ''), step).toBe(false);
    }
  });

  test('tenant output cannot forge it, in the log or as a detail after the host\'s error', () => {
    expect(isTenantBuildFault('podman: exit status 125', `RUN echo\n${HUNG}`)).toBe(false);
    expect(isTerminalBuildFailure('podman: exit status 125', `RUN echo\n${HUNG}`)).toBe(false);
    expect(isTenantBuildFault(`rootfs build: exit status 1 — ${HUNG}`, null)).toBe(false);
    expect(isTenantBuildFault(`podman build: exit status 125 — ${HUNG}`, null)).toBe(false);
  });
});

// ── THE FENCE: every denylist pattern, present and future ───────────────────
//
// This iterates TERMINAL_BUILD_PATTERNS itself, so a pattern added next year is
// covered the moment it is written. That is the point: the 2026-08-05 bug was
// not "someone wrote a bad regex", it was "this denylist matches USER-CONTROLLED
// TEXT and nothing checked that". A build log contains the customer's own
// Dockerfile, their package manager's chatter, their filenames.
//
// For each entry we assert BOTH directions, because either failure is expensive:
//   - matched from echoed source   -> a transient failure is never retried
//   - not matched in real output   -> three attempts wasted re-learning a
//                                     deterministic failure (~9 min each)
describe('no denylist pattern can be tripped by echoed Dockerfile source', () => {
  test('the denylist is non-empty and every entry carries a sample', () => {
    // Guards the guard: an empty list would make every assertion below vacuous.
    expect(TERMINAL_BUILD_PATTERNS.length).toBeGreaterThanOrEqual(10);
    for (const p of TERMINAL_BUILD_PATTERNS) {
      expect(p.sample.length, `${p.name} needs a sample`).toBeGreaterThan(0);
    }
  });

  test('every sample really does match its own pattern', () => {
    // If a sample drifts from its regex the two tests below pass vacuously.
    for (const p of TERMINAL_BUILD_PATTERNS) {
      expect(p.re.test(p.sample.toLowerCase()), `${p.name}: sample no longer matches`).toBe(true);
    }
  });

  for (const p of TERMINAL_BUILD_PATTERNS) {
    test(`[${p.name}] is IGNORED inside an echoed STEP instruction`, () => {
      // A defensive Dockerfile legitimately contains these strings — in an echo,
      // a comment, a guard clause. It must not doom its own build.
      const logs = [
        'STEP 1/9: FROM ubuntu:22.04',
        `STEP 2/9: RUN if [ -z "$OK" ]; then echo "${p.sample}" >&2; exit 1; fi`,
        'Get:1 http://archive.ubuntu.com/ubuntu jammy InRelease [270 kB]',
      ].join('\n');
      expect(isTerminalBuildFailure('podman build: exit status 1', logs)).toBe(false);
    });

    test(`[${p.name}] is still CAUGHT in real builder output`, () => {
      // The line this must not cross: stripping echoes must not blind the
      // classifier to an actual deterministic failure.
      const logs = ['STEP 2/9: RUN do-something', p.sample].join('\n');
      expect(isTerminalBuildFailure(null, logs)).toBe(true);
    });
  }

  test('and in errorMessage, which is the builder\'s own verdict', () => {
    for (const p of TERMINAL_BUILD_PATTERNS) {
      expect(isTerminalBuildFailure(p.sample, 'STEP 1/2: RUN echo hi')).toBe(true);
    }
  });
});

// ── the 2026-08-07 incident, verbatim ────────────────────────────────────────
// A tenant's Dockerfile ran `pnpm install` on node:22-bookworm-slim, which has
// no pnpm. Deterministic — yet it was retried, then sat in 'building' until the
// 10-minute stall reaper terminalized it and raised a production Error. The
// tenant waited 20 minutes to be told "command not found".
describe('a RUN step that cannot start is the tenant\'s bug, and is terminal', () => {
  const REAL_LOG = [
    '[1/2] STEP 1/5: FROM node:22-bookworm-slim AS build',
    '[1/2] STEP 2/5: WORKDIR /source',
    '--> 05adfd4cc2ed',
    '[1/2] STEP 3/5: COPY . /source',
    '--> f94df2d60b74',
    '[1/2] STEP 4/5: RUN ["sh","-lc","pnpm install --frozen-lockfile"]',
    '/usr/bin/sh: 1: pnpm: not found',
    'Error: building at STEP "RUN sh -lc pnpm install --frozen-lockfile": while running runtime: exit status 127',
  ].join('\n');

  test('the real log is terminal — it must fail fast, not retry three times', () => {
    expect(isTerminalBuildFailure('podman build: exit status 127', REAL_LOG)).toBe(true);
  });

  test('126 (not executable) is terminal for the same reason', () => {
    expect(isTerminalBuildFailure(null,
      'Error: building at STEP "RUN ./configure": while running runtime: exit status 126')).toBe(true);
  });

  test('a bare "not found" in ordinary output is NOT terminal', () => {
    // apt/npm say this constantly while a mirror is flaky — textbook transient,
    // exactly what the retry exists for. Matching bare "not found" would kill it.
    for (const log of [
      'E: Unable to locate package foo\nErr:1 http://archive.ubuntu.com noble/main amd64 Packages\n  404  Not Found',
      'npm warn tarball tarball data for foo@1.0.0 not found, retrying',
      'Error: building at STEP "RUN apt-get install -y foo": while running runtime: exit status 100',
    ]) {
      expect(isTerminalBuildFailure(null, log), log.slice(0, 40)).toBe(false);
    }
  });

  test('the tenant seeing 127 ECHOED in their own Dockerfile does not make it terminal', () => {
    // Same trap as the 2026-08-05 "unsupported uv architecture" regression: the
    // builder echoes each instruction before running it, and that text is the
    // customer's, not ours.
    const echoed = [
      'STEP 3/9: RUN sh -c \'command -v pnpm || { echo "while running runtime: exit status 127"; exit 0; }\'',
      '--> aabbccdd',
      'STEP 4/9: RUN echo ok',
    ].join('\n');
    expect(isTerminalBuildFailure(null, echoed)).toBe(false);
  });
});

// ── whose fault was it? ──────────────────────────────────────────────────────
describe('the egress-policy race is benign, exactly like backup', () => {
  // 2026-08-12: a single stopped sandbox raised a captureErr page AND a
  // cmd_failed event. The CP enqueues egress_policy against a box it just saw
  // running; the host runs it moments later and the box has stopped. The policy
  // is re-applied from stored metadata on the next start, so nothing is lost.
  const GONE = 'sandbox sbx_01KZTK2FP36VX5D1Y55PK6422F not running on this host';

  test('THE ALERT: egress_policy on a stopped sandbox does not page', () => {
    expect(isBenignCommandFailure('sandbox.egress_policy', GONE)).toBe(true);
  });

  test('backup keeps the behaviour it always had', () => {
    expect(isBenignCommandFailure('sandbox.backup', GONE)).toBe(true);
  });

  test('a REAL egress failure still pages', () => {
    // Only the lost-race message is benign. An nft/tap failure is ours.
    expect(isBenignCommandFailure('sandbox.egress_policy', 'nft: applying ruleset failed: permission denied')).toBe(false);
    expect(isBenignCommandFailure('sandbox.egress_policy', 'setupTAP pt-tap-9: file exists')).toBe(false);
  });

  test('the message alone is not the signal — an unrelated op still pages', () => {
    expect(isBenignCommandFailure('sandbox.start', GONE)).toBe(false);
    expect(isBenignCommandFailure('sandbox.exec', GONE)).toBe(false);
  });
});

describe('isTenantBuildFault separates their broken Dockerfile from our broken host', () => {
  const THEIRS = 'Error: building at STEP "RUN sh -lc pnpm install": while running runtime: exit status 127';
  const OURS = [
    'STEP 1/7: FROM nginx:1.27-alpine',
    'Error: creating build container: short-name "nginx:1.27-alpine" did not resolve to an alias',
    '[build failed] podman build: exit status 125',
  ].join('\n');

  test('a tenant RUN step exiting non-zero is theirs', () => {
    expect(isTenantBuildFault(null, THEIRS)).toBe(true);
    expect(isTenantBuildFault('podman build: exit status 127', null)).toBe(false); // the wrapper alone is not the signal
  });

  test('podman exit 125 is OURS and must never be downgraded', () => {
    // This is the one that must keep paging: it means podman could not create
    // the build container at all. Misfiling it as the tenant's fault would have
    // silenced the 2026-08-07 registries outage entirely.
    expect(isTenantBuildFault(null, OURS)).toBe(false);
    expect(isTenantBuildFault('podman build: exit status 125', OURS)).toBe(false);
  });

  test('ENOSPC and a lost host stay ours', () => {
    expect(isTenantBuildFault(null, 'write /var/lib/containers: no space left on device')).toBe(false);
    expect(isTenantBuildFault('host went away mid-build', null)).toBe(false);
  });

  test('the echoed-Dockerfile trap does not misfile OUR failure as theirs', () => {
    // A customer guard clause printing the marker must not make an infra
    // failure look like the tenant's fault — that would silence a real page.
    const echoedThenOurs = [
      'STEP 2/9: RUN sh -c \'true || echo "while running runtime: exit status 1"\'',
      'Error: creating build container: short-name "x" did not resolve to an alias',
      '[build failed] podman build: exit status 125',
    ].join('\n');
    expect(isTenantBuildFault(null, echoedThenOurs)).toBe(false);
  });

  test('ONE definition — the alert query and the event severity use the same rule', () => {
    // These live in two files and two languages; two copies would drift, and a
    // drift means either a tenant's Dockerfile pages us or a real outage goes
    // silent. The alert's SQL must embed this exact source of truth.
    const alertSrc = require('fs').readFileSync('scripts/alert-cron.ts', 'utf8');
    expect(alertSrc, 'alert-cron must filter on the same phrase as isTenantBuildFault')
      .toContain('while running runtime: exit status');

    const hostsSrc = require('fs').readFileSync('src/api/hosts.ts', 'utf8');
    expect(hostsSrc, 'the host-event severity must be derived, not hardcoded to error')
      .toContain('isTenantBuildFault(');
    expect(TENANT_RUN_STEP_FAILURE.source).toContain('while running runtime: exit status');
  });
});

// ── whose INPUTS were unusable? ──────────────────────────────────────────────
// 2026-08-08, verbatim from prod. Two builds referencing a private/absent tag
// paged us:
//
//   using unqualified-search registries (…/00-platinum-unqualified.conf)
//   Trying to pull docker.io/kortix/kortix-sandbox:selfhost-local...
//   Error: creating build container: initializing source
//   docker://kortix/kortix-sandbox:selfhost-local: reading manifest
//   selfhost-local in docker.io/kortix/kortix-sandbox: requested access to the
//   resource is denied
//   [build failed] podman build: exit status 125
//
// Nothing on our side was wrong — the #499 registries fix worked, the short name
// resolved, Docker Hub answered. We are simply not entitled to that image, and
// no operator attention changes that.
describe("a tenant's unusable image or repo is their problem, not a page", () => {
  const DENIED = [
    'using unqualified-search registries (/etc/containers/registries.conf.d/00-platinum-unqualified.conf)',
    'Trying to pull docker.io/kortix/kortix-sandbox:selfhost-local...',
    'Error: creating build container: initializing source docker://kortix/kortix-sandbox:selfhost-local: reading manifest selfhost-local in docker.io/kortix/kortix-sandbox: requested access to the resource is denied',
    '[build failed] podman build: exit status 125',
  ].join('\n');

  test('the real log is the tenant\'s fault', () => {
    expect(isTenantBuildFault('podman build: exit status 125', DENIED)).toBe(true);
  });

  test('and it is terminal — retrying a denied pull just wastes their time', () => {
    expect(isTerminalBuildFailure('podman build: exit status 125', DENIED)).toBe(true);
  });

  test('a missing tag, a private repo and bad git creds are all theirs', () => {
    for (const log of [
      'Error: reading manifest v99 in docker.io/acme/app: manifest unknown',
      'Error: initializing source: unauthorized: authentication required',
      'Error: initializing source docker://r.example.com/acme/web:1: reading manifest 1 in r.example.com/acme/web: authentication required',
      'Error: invalid reference format',
      "fatal: repository 'https://github.com/acme/private.git/' not found",
    ]) {
      expect(isTenantBuildFault(null, log), log.slice(0, 40)).toBe(true);
    }
  });

  // PROD 2026-10-19/20, seven pages: a tenant's base image on ghcr.io that
  // ghcr will not hand an anonymous pull token for (private or deleted). The
  // registry answers 403 DENIED at the token endpoint, so podman never reaches
  // the manifest and prints only the status, not the "requested access" body.
  const GHCR_DENIED = [
    'STEP 1/9: FROM ghcr.io/get-convex/convex-dashboard@sha256:f85cf0d0448b9c835ae3df5c7c1c6f0145dd4c8f0f92eb0245daf304efdd9f1a',
    'Error: creating build container: initializing source docker://ghcr.io/get-convex/convex-dashboard@sha256:f85cf0d0448b9c835ae3df5c7c1c6f0145dd4c8f0f92eb0245daf304efdd9f1a: Requesting bearer token: invalid status code from registry 403 (Forbidden)',
    '[build failed] podman build: exit status 125',
  ].join('\n');

  // As podman writes a 401 and a 403 (host-agent registry_login_test.go): one list for the retry, the page and the hint.
  const WANTS = [
    'Requesting bearer token: invalid status code from registry 401 (Unauthorized)',
    'Error: initializing source docker://r.io/a:1: unable to retrieve auth token: invalid username/password: unauthorized',
    'Error: reading manifest 1 in r.io/a: unauthorized: access token has insufficient scopes',
    'Error: reading manifest 1 in r.io/a: denied: Permission "x.get" denied on resource',
    'Error: reading manifest 1 in r.io/a: errors:\ndenied: denied\nunauthorized: authentication required',
    'Error: reading manifest 1 in r.io/a: received unexpected HTTP status: 403 Forbidden',
    'Error: pinging container registry r.io:5000: StatusCode: 403, ""',
  ];
  test('a registry that wants a login is theirs, terminal and told as that, in each way podman writes it', () => {
    for (const log of WANTS) {
      expect([isTenantBuildFault('podman build: exit status 125', log), isTerminalBuildFailure('podman build: exit status 125', log), LOGIN_WANTED.test(log)], log).toEqual([true, true, true]);
      for (const step of ['STEP 2/3:', '[1/2] STEP 2/3:']) {
        const echoed = `${step} RUN echo '${log.replaceAll('\n', ' ')}'\nsome real output\n`;
        expect([isTenantBuildFault('podman build: exit status 125', echoed), isTerminalBuildFailure('podman build: exit status 125', echoed)], echoed).toEqual([false, false]);
      }
    }
  });
  test('words like those that podman did not say of a registry decide nothing', () => {
    for (const log of [
      'denied: you may not', 'unauthorized: no', 'curl: (22) The requested URL returned error: 401', 'received unexpected HTTP status: 403 Forbidden', 'mkdir /x: permission denied: unknown',
      'Error: reading manifest 1 in r.io/denied: exit status 1', 'Error: reading manifest 1 in r.io/a: received unexpected HTTP status: 503 Service Unavailable',
      'Error: reading manifest 1 in r.io/a: toomanyrequests: slow down', 'Error: reading blob sha256:1: received unexpected HTTP status: 403 Forbidden',
    ]) {
      expect([isTenantBuildFault('podman build: exit status 125', log), isTerminalBuildFailure('podman build: exit status 125', log), LOGIN_WANTED.test(log)], log).toEqual([false, false, false]);
    }
  });

  test('a registry that refuses the pull token is theirs, and terminal', () => {
    expect(isTenantBuildFault('podman build: exit status 125', GHCR_DENIED)).toBe(true);
    expect(isTerminalBuildFailure('podman build: exit status 125', GHCR_DENIED)).toBe(true);
    // A token endpoint that is down or throttling is not their input.
    const flaky = GHCR_DENIED.replace('403 (Forbidden)', '503 (Service Unavailable)');
    expect(isTenantBuildFault('podman build: exit status 125', flaky)).toBe(false);
  });

  test('but OUR missing registry config is still OURS and must page', () => {
    // #499: the host lacked unqualified-search-registries. Same exit 125, same
    // "creating build container" prefix — and entirely our fault. Misfiling this
    // as the tenant's would have silenced that outage completely.
    const ours = [
      'STEP 1/7: FROM nginx:1.27-alpine',
      'Error: creating build container: short-name "nginx:1.27-alpine" did not resolve to an alias and no unqualified-search registries are defined in "/etc/containers/registries.conf"',
      '[build failed] podman build: exit status 125',
    ].join('\n');
    expect(isTenantBuildFault('podman build: exit status 125', ours)).toBe(false);
  });

  test('ENOSPC and a lost host stay ours', () => {
    expect(isTenantBuildFault(null, 'write /var/lib/containers: no space left on device')).toBe(false);
    expect(isTenantBuildFault('host went away mid-build', null)).toBe(false);
  });

  test('the alert query excludes the same class, and keeps ours', () => {
    const alert = require('fs').readFileSync('scripts/alert-cron.ts', 'utf8');
    const i = alert.indexOf("['failedBuilds'");
    // Strip comments: the block EXPLAINS why 'did not resolve to an alias' is
    // excluded, and a test that cannot tell code from prose would forbid saying so.
    const q = alert.slice(i, i + 2600).split('\n').filter((l: string) => !l.trim().startsWith('--')).join('\n');
    expect(q).toContain('!~* ${WANTS_LOGIN}');
    expect(q).toContain('${ECHOED_STEP}');
    // The one that must still page.
    expect(q, 'a host missing unqualified-search-registries is OURS — it must not be filtered')
      .not.toContain('did not resolve to an alias');
  });
});

describe('isDataDiskHeadroomDeferral', () => {
  const msg = 'backup deferred (data disk headroom below floor): backup sbx_x: 12 GiB free, 3072 MiB needed, floor 5% = 42 GiB of 840 GiB';
  test('matches a backup deferred by the host for headroom', () => {
    expect(isDataDiskHeadroomDeferral('sandbox.backup', msg)).toBe(true);
  });
  test('is scoped to sandbox.backup and the exact prefix', () => {
    expect(isDataDiskHeadroomDeferral('sandbox.archive', msg)).toBe(false);
    expect(isDataDiskHeadroomDeferral('sandbox.backup',
      'backup rootfs integrity gate (FROZEN capture — this is real): refusing to upload x')).toBe(false);
    expect(isDataDiskHeadroomDeferral('sandbox.backup', '')).toBe(false);
    expect(isDataDiskHeadroomDeferral('sandbox.backup', null)).toBe(false);
  });
  test('stays severity-only: it is not a retry short-circuit', () => {
    expect(isBenignCommandFailure('sandbox.backup', msg)).toBe(false);
  });
});

// Prod 2026-09-30 00:30:57Z, verbatim from all five hosts.
describe('isTransientCasGcAbort', () => {
  const stall = 'cas.gc: get manifest platinum-production/prod/templates/tpl_01M0MV36GRY7DV7PQQ1YC60DT5/manifest.json (abort, fail-closed): after 8 attempts: read: Get "https://s3.nl-ams.scw.cloud/platinum-production/prod/templates/tpl_01M0MV36GRY7DV7PQQ1YC60DT5/manifest.json": context deadline exceeded';
  test('an S3 or CP timeout while building the live set does not page', () => {
    expect(isTransientCasGcAbort('cas.gc', stall)).toBe(true);
    expect(isTransientCasGcAbort('cas.gc', 'cas.gc: fetch live-manifest list from CP: context deadline exceeded')).toBe(true);
  });
  test('a broken live set still pages', () => {
    expect(isTransientCasGcAbort('cas.gc', 'cas.gc: get manifest b/k/manifest.json (abort, fail-closed): after 8 attempts: The specified key does not exist.')).toBe(false);
    expect(isTransientCasGcAbort('cas.gc', 'cas.gc: get manifest b/k/manifest.json (abort, fail-closed): after 8 attempts: decode: unexpected EOF')).toBe(false);
    expect(isTransientCasGcAbort('cas.gc', 'cas.gc: live set is empty after fetching 12 manifests — refusing to sweep')).toBe(false);
    expect(isTransientCasGcAbort('sandbox.backup', stall)).toBe(false);
  });
});

// A build context that is not a .tar.gz fails in `tar -xzf` before podman
// runs (templates.go). The context object is immutable per upload, so every
// retry downloads the same bytes and fails the same way: 3 attempts, then
// "(retries exhausted)" paging as ours.
describe('a corrupt build context is the tenant\'s input, and terminal', () => {
  const CORRUPT = [
    'extract build context: exit status 2: gzip: stdin: invalid compressed data--format violated\ntar: Child returned status 1\ntar: Error is not recoverable: exiting now',
    'extract build context: exit status 2: gzip: stdin: not in gzip format\ntar: Child returned status 1',
    'extract build context: exit status 2: tar: Unexpected EOF in archive\ngzip: stdin: unexpected end of file',
    'extract build context: exit status 2: tar: This does not look like a tar archive\ntar: Exiting with failure status due to previous errors',
  ];

  test('not retried, and filed as theirs', () => {
    for (const msg of CORRUPT) {
      expect(isTerminalBuildFailure(msg, `[build failed] ${msg}`), msg.slice(0, 60)).toBe(true);
      expect(isTenantBuildFault(msg, null), msg.slice(0, 60)).toBe(true);
    }
  });

  test('a context that never arrived is still retried', () => {
    const download = 'download build context build-contexts/01J.tar.gz: s3.download GET: connection reset by peer';
    expect(isTerminalBuildFailure(download, null)).toBe(false);
    expect(isTenantBuildFault(download, null)).toBe(false);
  });
});

// The host refuses a Containerfile before podman runs when buildah 1.33 would
// mount outside its cache dir (CVE-2024-9675) or a spec value would add lines
// (host-agent containerfile_guard.go). The same file is refused on every
// attempt and host: not retried, filed as the tenant's, never paged.
describe('a Containerfile the host refused is the tenant\'s input, and terminal', () => {
  const REFUSED = [
    'Containerfile refused: line 1: FROM aec-build/acme-web:123 names another build\'s local image; use a registry image (in "FROM aec-build/acme-web:123")',
    'Containerfile refused: line 4: RUN --mount=type=cache: id "../x" has a ".." path component, which would put the cache outside the build cache directory; use a plain id (id=pip) or an absolute one (id=/root/.cache/pip) (in "RUN --mount=type=cache,id=../x,target=/c true")',
    'Containerfile refused: a Containerfile whose name ends in .in is run through cpp by this builder, so it is not built as written; rename it (for example to Dockerfile)',
    'Containerfile refused: step 2 workdir path: a line break would add lines to the Containerfile',
  ];

  test('not retried, filed as theirs, and kept out of the build_failed page', () => {
    for (const msg of REFUSED) {
      const logs = buildLogsForCompletion(false, 'FROM alpine\n', msg) ?? '';
      expect(isTerminalBuildFailure(msg, logs), msg.slice(0, 60)).toBe(true);
      expect(isDeterministicInputFailure(msg, logs), msg.slice(0, 60)).toBe(true);
      expect(isTenantBuildFault(msg, logs), msg.slice(0, 60)).toBe(true);
      // alert-cron's build_failed filter, evaluated the way Postgres does.
      expect(/\[build failed\] Containerfile refused( at line [0-9]+)?: [^\n]*$/.test(logs), msg.slice(0, 60)).toBe(true);
    }
    const alertSrc = require('fs').readFileSync('scripts/alert-cron.ts', 'utf8');
    expect(alertSrc).toContain(String.raw`!~ '\\[build failed\\] Containerfile refused( at line [0-9]+)?: [^\\n]*$'`);
  });

  test('only the host\'s own verdict counts: the phrase in build output does not make a failure theirs', () => {
    const printed = 'STEP 3/9: RUN make\nContainerfile refused at line 1: nope\nError: creating build container: short-name "x" did not resolve to an alias';
    expect(isTenantBuildFault('podman build: exit status 125', printed)).toBe(false);
    // …and a real host failure appended after it still pages.
    expect(/\[build failed\] Containerfile refused( at line [0-9]+)?: [^\n]*$/.test(
      buildLogsForCompletion(false, '[build failed] Containerfile refused at line 1: x\nmore output', 'podman build: exit status 125') ?? '')).toBe(false);
  });
});

// Lineage health (buildScheduler.ts) holds a failure against the host it ran
// on. A terminal failure of the input fails on every host and must not; one
// that can be a single host's fault must.
test('only terminal failures a host can cause count against the host', () => {
  const hostCaused = TERMINAL_BUILD_PATTERNS.filter((p) => p.host).map((p) => p.name).sort();
  expect(hostCaused).toEqual(['base_image_unusable', 'boot_test', 'disk_full', 'eperm_or_arch']);
  for (const p of TERMINAL_BUILD_PATTERNS) expect(isDeterministicInputFailure(null, p.sample), p.name).toBe(!p.host);
  // A RUN step exiting 1 is retried, and broken egress looks exactly like it.
  expect(isDeterministicInputFailure(null, 'Error: building at STEP "RUN apt-get update": while running runtime: exit status 1')).toBe(false);
});

// Prod 2026-12-14: uploads named .tar.gz that were not gzip, as the host words it now.
test('an upload that is not gzip is the tenant\'s and is not retried; a broken stream is ours', () => {
  const key = 'build-contexts/01M9SCTPXW4PGJNGATHBG7CXXZ-effdce053d37d360.tar.gz';
  const patch = `template.patch: stage files[0] (${key}): gunzip ${key}: `;
  for (const msg of [`${patch}gzip: invalid header`, 'extract build context: gunzip build context: gzip: invalid header: ']) {
    expect(isTenantBuildFault(msg, null), msg).toBe(true);
    expect(isTerminalBuildFailure(msg, null), msg).toBe(true);
  }
  expect(isTenantBuildFault(`${patch}unexpected EOF`, null)).toBe(false);
  expect(isTenantBuildFault('template.patch: materialize source rootfs (template=tpl_1): gunzip chunk: gzip: invalid header', null)).toBe(false);
});

test('a Railpack step that fails is the tenant\'s and is not retried; BuildKit or podman failing is ours', () => {
  for (const theirs of ['Railpack build failed: a step exited with status 1', 'Railpack build failed: No start command detected'])
    expect([isTerminalBuildFailure(theirs, null), isTenantBuildFault(theirs, null)], theirs).toEqual([true, true]);
  for (const ours of ['railpack build: exit status 125', 'railpack plan: a download failed: exit status 75', 'railpack: import the image: exit status 125'])
    expect([isTerminalBuildFailure(ours, null), isTenantBuildFault(ours, null)], ours).toEqual([false, false]);
  // The build's own output cannot say it.
  expect(isTenantBuildFault('railpack build: exit status 125', '#9 Railpack build failed: x')).toBe(false);
});

// host-agent build_store.go: what its explain() puts before the cause.
test('a build that needed more memory than a build may use is not retried, filed as theirs, and kept out of the build_failed page', () => {
  const msg = 'the build needed more memory than the 32 GiB a build may use';
  const alert = String.raw`\\[build failed\\] the build needed more memory than the [0-9]+ GiB a build may use\\n*$`;
  expect(require('fs').readFileSync('scripts/alert-cron.ts', 'utf8')).toContain(`!~ '${alert}'`);
  const pages = (said: string, logs = 'STEP 2/2: RUN make\n') => !new RegExp(alert.replaceAll('\\\\', '\\')).test(buildLogsForCompletion(false, logs, said)!);
  expect([isTerminalBuildFailure(msg, null), isTenantBuildFault(msg, null), isDeterministicInputFailure(msg, null), pages(msg)]).toEqual([true, true, true, false]);
  // Killed for any other reason, it is retried and pages. The build's own output cannot say it.
  const killed = 'podman build: signal: killed';
  expect([isTerminalBuildFailure(killed, null), isTenantBuildFault(killed, `#9 ${msg}`), pages(killed, `[build failed] ${msg}\n`)]).toEqual([false, false, true]);
});

describe('a build with a store of its own', () => {
  const OUTGROWN = [
    'podman build: writing blob: storing blob to file "/x": to file: io: read/write on closed pipe',
    'rootfs build: exit status 1 — tar: x: Cannot write: No space left on device',
    'rootfs build: exit status 3 — insufficient build-disk space',
  ];
  const full = (cause: string) => `the build ran out of disk space, of which it can use 64 GiB: ${cause}`;

  test('that needs more disk than it has is not retried, filed as theirs, and kept out of the build_failed page', () => {
    const alert = String.raw`\\[build failed\\] the build ran out of disk space, of which it can use [0-9]+ GiB: [^\\n]*$`;
    expect(require('fs').readFileSync('scripts/alert-cron.ts', 'utf8')).toContain(`!~ '${alert}'`);
    const pages = (msg: string, logs = 'STEP 2/2: RUN make\n') => !new RegExp(alert.replaceAll('\\\\', '\\')).test(buildLogsForCompletion(false, logs, msg)!);
    for (const cause of OUTGROWN) {
      const msg = full(cause);
      expect([isTerminalBuildFailure(msg, null), isTenantBuildFault(msg, null), isDeterministicInputFailure(msg, null), pages(msg)], cause).toEqual([true, true, true, false]);
      // Without a store of its own it is the host's disk that is full, or was for a moment.
      expect([isTenantBuildFault(cause, null), isDeterministicInputFailure(cause, null), pages(cause)], cause).toEqual([false, false, true]);
    }
    // The build's own output cannot say it.
    const ours = 'podman build: exit status 125';
    expect([isTenantBuildFault(ours, `#9 ${full('x')}`), pages(ours, `[build failed] ${full('x')}\n`)]).toEqual([false, true]);
  });

  test('is refused by a host that has no room or no such stores, and only such a build is', () => {
    const own = { store: 'own' }, app = { ...own, noDockerfile: true };
    const room = 'no room on this host for a build with a store of its own: it and its template take up to 108 GiB, and of the 90 GiB free, 40 GiB are kept and up to 0 GiB are for the templates of other builds';
    const none = 'this host cannot give a build a store of its own: it needs PT_BUILD_ROOTLESS=1, the build slice and /etc/pt-builder/own-store.conf';
    // An older agent, of three paths: as it was sent, resolved from a subdir, and with Railpack's fence behind.
    const escapes = ['../../this-host-agent-cannot-give-a-build-its-own-store/Dockerfile', '../../Dockerfile', '../../this-host-agent-cannot-build-every-app-with-railpack']
      .map((path) => `dockerfile "${path}" escapes the build context`);
    expect(hostRefusal(own, room)).toBe(NO_ROOM_HOST);
    for (const said of [none, ...escapes]) expect([hostRefusal(own, said), hostRefusal(app, said)], said).toEqual([NO_OWN_STORE_HOST, NO_OWN_STORE_HOST]);
    for (const said of [room, none, ...escapes]) expect(hostRefusal({}, said), said).toBeNull();
    // What only an app without a Dockerfile is refused for stays that, and the rest is no refusal.
    const lacks = 'Containerfile refused: there is no "Dockerfile" in the repository';
    expect([hostRefusal(app, lacks), hostRefusal(own, lacks)]).toEqual([NO_RAILPACK_HOST, null]);
    for (const said of [full(room), 'build store: mkfs.ext4: exit status 1', 'dockerfile "Dockerfile" resolves outside the build context (symlink)', null]) expect(hostRefusal(app, said), String(said)).toBeNull();
    // Ours, wherever it is judged: retried where it can, never billed.
    expect(hostRefusal({}, 'this host cannot build in a VM now: no builder image')).toBe(NO_VM_HOST);
    expect(hostRefusal({}, 'no room on this host for a build: it and its template take up to 80 GiB')).toBe(NO_ROOM_HOST);
    for (const ours of [NO_ROOM_HOST, NO_OWN_STORE_HOST, NO_RAILPACK_HOST, NO_VM_HOST]) expect([isTerminalBuildFailure(ours, ours), isTenantBuildFault(ours, ours)]).toEqual([false, false]);
  });
});

test('a folder that is no site is the owner\'s mistake on every host; a site a host cannot build is not', () => {
  const said = 'The site was not published: "assets/app.js" is larger than 50 MiB', site = { staticDir: 'dist' };
  expect([isTenantBuildFault(said), isTerminalBuildFailure(said), isDeterministicInputFailure(said)]).toEqual([true, true, true]);
  // A step of the build that prints the words is no verdict of the host's.
  expect(isTenantBuildFault('site folder: upload the site: the storage answered 503', said)).toBe(false);
  for (const ours of ['site folder: open the image: exit status 125', 'the address for the site could not be asked for: the answer has none'])
    expect([isTenantBuildFault(ours), isTerminalBuildFailure(ours)], ours).toEqual([false, false]);
  const fence = 'dockerfile "/a/this-host-agent-cannot-keep-a-folder-of-a-build/Dockerfile" escapes the build context';
  for (const words of ['this host cannot keep a folder of a build: it needs PT_BUILD_ROOTLESS=1', fence]) {
    expect([hostRefusal(site, words), hostRefusal({}, words), isTenantBuildFault(NO_SITE_HOST), isTerminalBuildFailure(NO_SITE_HOST)], words).toEqual([NO_SITE_HOST, null, false, false]);
  }
});
