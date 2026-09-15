// Shared emitter for the Go→TS wire-contract suites.
//
// Each of those suites proves that one payload the host agent ACTUALLY
// produces is the payload the control plane parses — by running the Go test
// that emits it from production helpers, never a hand-maintained lookalike.
// That is the whole value: a lookalike fixture drifts silently, and the pair
// of parsers is exactly where a partially rolled fleet breaks.
//
// WHY THIS EXISTS. Three of those suites were written as
//
//     const supplied = process.env.PT_..._WIRE_ARTIFACT;
//     test.skipIf(!supplied)('actual Go artifact matches ...', () => { ... });
//
// and nothing in the repository ever sets that variable — not the workflows,
// not a script, not another test. So they skipped on every machine and in
// every CI run since the day they were added: three Go↔TS contracts with a
// test file, a Go emitter, and zero coverage anywhere. Same class as the
// layer-cache gate on the wrong filesystem — the mechanism reads healthy while
// measuring nothing.
//
// So the artifact is EMITTED by default and the environment variable stays as
// the override for a runner that produced it elsewhere. `skip` is reserved for
// the one case where emitting is genuinely impossible.
//
// hosts/host-agent/cmd/host-agent does not build on darwin: reaper.go and
// disk_reclaim.go read syscall.Stat_t.Atim, which is Atimespec there, so `go
// test` cannot even compile the package. That is a property of the agent, not
// of these contracts, and it is why a macOS developer gets a skip with the
// override named rather than a red suite they cannot fix. CI is Linux, where
// nothing is skipped.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** False only where the host-agent package cannot be compiled at all. */
export const GO_WIRE_EMITTER_AVAILABLE = process.platform === 'linux';

/** CI compiles this checkout once, outside Bun's per-test timeout. Each call
 * still executes the real Go test and emits a fresh artifact; no test result
 * or JSON fixture is cached. A missing supplied binary fails, never skips. */
export function runGoWireTest(hostAgent: string, pattern: string, env: NodeJS.ProcessEnv) {
  const binary = process.env.PT_GO_WIRE_TEST_BINARY;
  return Bun.spawnSync(binary
    ? [binary, `-test.run=${pattern}`, '-test.count=1']
    : ['go', 'test', './cmd/host-agent', '-run', pattern, '-count=1'], {
    cwd: binary ? join(hostAgent, 'cmd/host-agent') : hostAgent,
    env,
  });
}

export const goWireSkipReason =
  'the host-agent Go package only builds on Linux (syscall.Stat_t.Atim), so the artifact ' +
  'cannot be emitted here — run this on Linux, or supply a Linux-emitted artifact through ' +
  'the suite\'s PT_*_WIRE_ARTIFACT variable';

export function hostAgentDir(overrideEnv?: string): string {
  const root = (overrideEnv && process.env[overrideEnv]) || resolve(import.meta.dir, '../../../..');
  return join(root, 'hosts/host-agent');
}

/**
 * Run one Go emitter test and return the JSON document it wrote.
 *
 * `artifactEnv` short-circuits with a document emitted elsewhere; it is an
 * override, never the default, for the reason in the header.
 */
export function goWireArtifact<T>(opts: {
  /** PT_*_WIRE_ARTIFACT — a whole artifact supplied by another runner. */
  artifactEnv: string;
  /** The Go test to run, as an anchored -run pattern. */
  goTest: string;
  /** PT_*_WIRE_DIR — the variable the Go test reads for its output directory. */
  dirEnv: string;
  /** Basename the Go test writes inside that directory. */
  file: string;
  /** Where hosts/host-agent lives. */
  hostAgent: string;
}): T {
  const supplied = process.env[opts.artifactEnv];
  if (supplied) return JSON.parse(supplied) as T;

  const dir = mkdtempSync(join(tmpdir(), 'platinum-go-wire-'));
  try {
    const result = runGoWireTest(opts.hostAgent, opts.goTest, { ...process.env, [opts.dirEnv]: dir });
    if (result.exitCode !== 0) {
      throw new Error(
        `${opts.goTest} did not emit its wire artifact (exit ${result.exitCode}):\n` +
          new TextDecoder().decode(result.stderr),
      );
    }
    return JSON.parse(readFileSync(join(dir, opts.file), 'utf8')) as T;
  } finally {
    // Parsed synchronously above. The emitters write no service state and no
    // credentials, so the directory holds only the JSON document.
    rmSync(dir, { recursive: true, force: true });
  }
}
