// A global template's entrypoint (up to TEMPLATE_ENTRYPOINT_MAX_GLOBAL) through the image build
// and the guest. The host hands it to the build as one argument (host-agent templates.go
// buildTemplateFromImage: `--entrypoint <entrypoint>`); template-from-docker.sh's own
// explicit-entrypoint step, read from the script with only its log and rootfs writer stubbed,
// writes /sbin/pt-app as `exec sh -c "<entrypoint>"`; and sh runs that file as the guest does,
// one exec with the whole program as one argument (Linux MAX_ARG_STRLEN: 131072 bytes).

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEMPLATE_ENTRYPOINT_MAX_GLOBAL } from './templateSpecSteps';

const SCRIPT = readFileSync(join(import.meta.dir, '../../../../infra/scripts/template-from-docker.sh'), 'utf8');
const root = mkdtempSync(join(tmpdir(), 'pt-entrypoint-build-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The script's `case "$ENTRYPOINT_MODE"` arm for an explicit entrypoint, as it is in the script. */
function explicitArm(): string {
  const at = SCRIPT.indexOf('log "Entrypoint: explicit');
  const start = SCRIPT.lastIndexOf('\n  *)\n', at);
  const end = SCRIPT.indexOf('\n    ;;\n', at);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(at);
  return SCRIPT.slice(start + 1, end + 8);
}

/** Runs the build's step with the entrypoint as one argument; the pt-app it wrote, and its log. */
function build(entrypoint: string): { ptApp: string; log: string } {
  const r = Bun.spawnSync(['bash', '-c', `set -euo pipefail
log() { printf 'LOG %s\\n' "$*"; }
rfs_w() { mkdir -p "$ROOT$(dirname "$1")"; printf '%s' "$ROOT$1"; }
ENTRYPOINT_MODE="$1"
case "$ENTRYPOINT_MODE" in
${explicitArm()}
esac`, 'build', entrypoint], { env: { ...process.env, ROOT: root } });
  expect(r.stderr.toString()).toBe('');
  expect(r.exitCode).toBe(0);
  return { ptApp: join(root, 'sbin/pt-app'), log: r.stdout.toString() };
}

// What browsers/image.ts forDoubleQuotes does to a program before it is an entrypoint.
const forDoubleQuotes = (s: string) => s.replace(/[\\"$`]/g, '\\$&');

test('a 60000-character entrypoint is built into /sbin/pt-app and runs as one sh -c argument', () => {
  // A program with quotes, $ and backticks, as the browser supervisor has, padded to 60000.
  const head = `p='`, tail = `'; printf '%s %s %s' "\${#p}" "$(echo "sub shell")" \`echo tick\``;
  const program = head + 'x'.repeat(60_000 - head.length - tail.length) + tail;
  const entrypoint = forDoubleQuotes(program);
  expect(program.length).toBe(60_000);
  expect(entrypoint.length).toBeLessThanOrEqual(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
  const { ptApp } = build(entrypoint);
  expect(readFileSync(ptApp, 'utf8')).toBe(`#!/bin/sh\nexec sh -c "${entrypoint}"\n`);
  const run = Bun.spawnSync(['sh', ptApp]);
  expect(run.stderr.toString()).toBe('');
  expect(run.stdout.toString()).toBe(`${60_000 - head.length - tail.length} sub shell tick`);
});

test('the build log shows the head of a long entrypoint and its length, not all of it', () => {
  const entrypoint = `echo ${'y'.repeat(TEMPLATE_ENTRYPOINT_MAX_GLOBAL - 5)}`;
  const { log } = build(entrypoint);
  expect(log).toBe(`LOG Entrypoint: explicit — '${entrypoint.slice(0, 200)}… (${TEMPLATE_ENTRYPOINT_MAX_GLOBAL} characters)'\n`);
  // A short one is shown whole, as before.
  expect(build('sleep infinity').log).toBe(`LOG Entrypoint: explicit — 'sleep infinity'\n`);
});
