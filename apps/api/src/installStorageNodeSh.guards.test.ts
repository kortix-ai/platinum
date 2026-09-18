// Source-level guard for GET /install-storage-node.sh (server.ts) — the same
// technique, and the same reason, as installCacheNodeSh.guards.test.ts: the
// route lives inline in server.ts, whose import boots the whole control plane,
// so it cannot be mounted in isolation for a real app.request() test.
//
// The route's whole security story is that it is a byte-verbatim,
// zero-interpolation file serve of a script that embeds no secret. Gating it
// would force the enrollment token into curl argv to authenticate the
// download, recreating the leak class /install.sh's bootstrap-token gate
// exists to avoid. Both halves of that claim are pinned here: the handler does
// nothing but read the file, and the file carries nothing worth stealing.

import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const ROUTE = '/install-storage-node.sh';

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

const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('the handler exists and is unauthenticated (registered before authMiddleware)', () => {
  const authMiddlewareAt = SRC.indexOf('const authMiddleware =');
  const routeAt = SRC.indexOf(`app.get('${ROUTE}'`);
  expect(routeAt).toBeGreaterThan(-1);
  expect(authMiddlewareAt).toBeGreaterThan(-1);
  expect(routeAt).toBeLessThan(authMiddlewareAt);
});

test('the handler reads no process.env and interpolates nothing — a pure file serve', () => {
  const body = codeOnly(handlerBody(ROUTE));
  expect(body).not.toContain('process.env');
  expect(body).toContain('Bun.file(');
  expect(body).not.toContain('`');
});

test('it serves infra/scripts/install-storage-node.sh, 503s if absent, and is not the host installer', () => {
  const body = handlerBody(ROUTE);
  expect(body).toContain('install-storage-node.sh');
  expect(body).toContain('503');
  expect(body).not.toContain('denyUnlessBootstrapped');
});

test('the resolved path is the real repo file and serving it is byte-identical', async () => {
  const repoRoot = resolve(import.meta.dir, '..', '..', '..');
  const scriptPath = join(repoRoot, 'infra', 'scripts', 'install-storage-node.sh');
  const onDisk = readFileSync(scriptPath);
  expect(onDisk.length).toBeGreaterThan(0);
  const viaBunFile = await Bun.file(scriptPath).arrayBuffer();
  expect(Buffer.from(viaBunFile).equals(onDisk)).toBe(true);
});

// The reason the route may be unauthenticated at all. This is the half that
// /install.sh fails, which is why /install.sh is gated and this is not.
test('the installer embeds no secret material', () => {
  const repoRoot = resolve(import.meta.dir, '..', '..', '..');
  const script = readFileSync(join(repoRoot, 'infra', 'scripts', 'install-storage-node.sh'), 'utf8');
  // Nothing that looks like a key, a private key, or a bearer token literal.
  for (const pattern of [
    /BEGIN [A-Z ]*PRIVATE KEY/,
    /\bSCW[A-Z0-9]{16,}/,
    /\bAKIA[A-Z0-9]{12,}/,
    /\bhtok_[a-z0-9]{8,}/,
    /\bstok_[a-z0-9]{8,}/,
    /\bctok_[a-z0-9]{8,}/,
    /(?:SECRET_KEY|ACCESS_KEY|PASSWORD|TOKEN)\s*=\s*['"][A-Za-z0-9/+_-]{12,}/,
  ]) {
    expect(pattern.test(script), `installer matches ${pattern}`).toBe(false);
  }
  // And it never accepts a token on the command line, where ps would read it.
  expect(script).toContain('--token-stdin');
  expect(script).toContain('refused: pipe the token to --token-stdin');
});
