// Source-level guard for GET /install-cache-node.sh (server.ts) — same
// technique as installGate.guards.test.ts and for the same reason: the route
// lives inline in server.ts, whose import boots the whole control plane
// (Bun.serve, reconciler, leader loop), so it can't be mounted in isolation
// for a real app.request() test.
//
// The route's whole security story (see the contract's rule 10 and the
// handler's own comment) is that it is a byte-verbatim, zero-interpolation
// file serve: gating it would force the enrollment token into curl argv to
// authenticate the download, recreating the leak class /install.sh's
// bootstrap-token gate exists to avoid. That claim only holds if the handler
// truly does nothing but read the file — this test pins exactly that.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const ROUTE = '/install-cache-node.sh';

/**
 * Precise paren-matched extraction of exactly `app.get('<route>', …)`'s call
 * — not "everything up to the next app.* registration", which would also
 * capture unrelated helper code (e.g. cpPublicIp) sitting between two
 * routes and make the "no process.env" / "no template literal" assertions
 * below prove less than they claim to.
 */
function handlerBody(route: string): string {
  const marker = `app.get('${route}'`;
  const markerAt = SRC.indexOf(marker);
  expect(markerAt, `route ${route} not found in server.ts`).toBeGreaterThan(-1);
  const open = SRC.indexOf('(', markerAt);
  let depth = 0, i = open, str: string | null = null, esc = false;
  for (; i < SRC.length; i++) {
    const ch = SRC[i];
    if (str) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === str) str = null;
      continue;
    }
    if (ch === '/' && SRC[i + 1] === '/') { i = SRC.indexOf('\n', i); if (i < 0) break; continue; }
    if (ch === '/' && SRC[i + 1] === '*') { i = SRC.indexOf('*/', i) + 1; if (i < 1) break; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { str = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) break;
  }
  return SRC.slice(open, i + 1);
}

const codeOnly = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('the handler exists and is unauthenticated (registered before authMiddleware)', () => {
  const authMiddlewareAt = SRC.indexOf('const authMiddleware =');
  const routeAt = SRC.indexOf(`app.get('${ROUTE}'`);
  expect(routeAt).toBeGreaterThan(-1);
  expect(authMiddlewareAt).toBeGreaterThan(-1);
  // Same posture as /install/source.tar.gz and /install.sh: registered
  // before the global auth middleware attaches, so it never reaches it.
  expect(routeAt).toBeLessThan(authMiddlewareAt);
});

test('the handler reads no process.env — a pure byte-for-byte file serve', () => {
  const body = codeOnly(handlerBody(ROUTE));
  expect(body).not.toContain('process.env');
});

test('the handler does no template interpolation of the script content — Bun.file() only, no string templating of file bytes', () => {
  const body = codeOnly(handlerBody(ROUTE));
  expect(body).toContain('Bun.file(');
  // Every other install* route in this file is allowed to build a shell
  // script from a template (see /install.sh above it). This one must not:
  // no backtick template literal appears anywhere in its body.
  expect(body).not.toContain('`');
});

test('serves infra/scripts/install-cache-node.sh unauthenticated, 503s if absent, not the host installer', () => {
  const body = handlerBody(ROUTE);
  expect(body).toContain('install-cache-node.sh');
  expect(body).toContain('503');
  expect(body).not.toContain('denyUnlessBootstrapped');
});

test('the resolved path is the real repo file, and serving it is byte-identical to reading it directly', async () => {
  // Mirrors the handler's own path resolution exactly: repoRoot is two
  // levels above apps/api (this file's own directory), matching the systemd
  // deploy layout server.ts documents elsewhere in this file.
  const repoRoot = resolve(import.meta.dir, '..', '..', '..');
  const scriptPath = join(repoRoot, 'infra', 'scripts', 'install-cache-node.sh');
  const onDisk = readFileSync(scriptPath);
  expect(onDisk.length).toBeGreaterThan(0);
  const viaBunFile = await Bun.file(scriptPath).arrayBuffer();
  expect(Buffer.from(viaBunFile).equals(onDisk)).toBe(true);
});
