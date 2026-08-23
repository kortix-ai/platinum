// Source-level guard for the host-installer secret leak (panels-style — see
// db-client-guards.test.ts).
//
// The two install endpoints live inline in server.ts, whose import boots the
// whole control plane (Bun.serve, reconciler, leader loop), so they can't be
// mounted in isolation. What actually has to hold is a positional property, and
// position is exactly what a source assertion can pin:
//
//   in BOTH handlers, the bootstrap-token gate runs BEFORE anything else — and
//   in /install.sh specifically, before any process.env secret is read.
//
// Ordering is not cosmetic. Pre-fix, /install.sh's body read PT_S3_*,
// PT_VSOCK_PROXY_TOKEN and PT_MIGRATE_SSH_KEY_B64 into the response, and called
// cpPublicIp() — an outbound fetch to api.ipify.org whose result (the CP's
// public IP) was echoed back. All of it was reachable with a bare curl.
//
// A future refactor that moves these handlers into their own module should move
// this guard with them and swap it for real app.request() tests.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

/** Body of `app.get('<route>', …)` up to the next top-level `app.` registration. */
function handlerBody(route: string): string {
  const start = SRC.indexOf(`app.get('${route}'`);
  expect(start, `route ${route} not found in server.ts`).toBeGreaterThan(-1);
  const rest = SRC.slice(start + 1);
  const end = rest.search(/\napp\.(get|post|put|delete|all|use)\(/);
  return end === -1 ? rest : rest.slice(0, end);
}

/** Strip comments — these assertions are about executed code, and the comments
 *  around the gate necessarily name the very things being asserted absent. */
const codeOnly = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

// Secrets the installer embeds. Reading ANY of them before the gate means an
// unauthenticated request has already touched credential material.
const SECRET_ENV = [
  'PT_S3_ACCESS_KEY',
  'PT_S3_SECRET_KEY',
  'PT_VOLUME_S3_ACCESS_KEY',
  'PT_VOLUME_S3_SECRET_KEY',
  'PT_VSOCK_PROXY_TOKEN',
  'PT_MIGRATE_SSH_KEY_B64',
];

const GATE = 'denyUnlessBootstrapped';

for (const route of ['/install.sh', '/install/source.tar.gz']) {
  test(`${route} calls the bootstrap gate`, () => {
    expect(handlerBody(route)).toContain(GATE);
  });

  test(`${route} gates before it does any work`, () => {
    const body = handlerBody(route);
    const gateAt = body.indexOf(GATE);
    // The gate must be in the first few statements, not buried after setup.
    const before = body.slice(0, gateAt);
    expect(before.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//')).length)
      .toBeLessThanOrEqual(3);
  });
}

test('/install.sh reads no secret env var before the gate', () => {
  const body = handlerBody('/install.sh');
  const gateAt = body.indexOf(GATE);
  expect(gateAt).toBeGreaterThan(-1);
  const before = codeOnly(body.slice(0, gateAt));
  for (const k of SECRET_ENV) {
    expect(before, `${k} is read before the bootstrap gate`).not.toContain(k);
  }
});

test('/install.sh does not trigger the outbound public-IP probe before the gate', () => {
  const body = handlerBody('/install.sh');
  const before = codeOnly(body.slice(0, body.indexOf(GATE)));
  expect(before).not.toContain('cpPublicIp');
});

// The whole point of the fix: these two must never diverge again. Pre-fix,
// source.tar.gz hand-rolled a token check and install.sh had none at all.
test('neither handler hand-rolls its own token check', () => {
  for (const route of ['/install.sh', '/install/source.tar.gz']) {
    const body = codeOnly(handlerBody(route));
    expect(body, `${route} should delegate to ${GATE}, not re-implement the lookup`)
      .not.toContain('hostBootstrapTokens');
  }
});

// The generated installer fetches the bundle with the token still live. It must
// use a header: a query string is retained by Cloudflare/Caddy access logs, and
// the token stays usable until /register spends it post-reboot.
test('the generated installer fetches the bundle with an Authorization header', () => {
  const body = handlerBody('/install.sh');
  const fetchLine = body.split('\n').find((l) => l.includes('/install/source.tar.gz') && l.includes('$API_URL'));
  expect(fetchLine, 'bundle fetch not found in the generated script').toBeDefined();
  expect(fetchLine, 'bundle fetch must not put the token in the query string')
    .not.toContain('token=$TOKEN');
  expect(body).toContain('-H "Authorization: Bearer $TOKEN"');
});

// The operator-facing copy-paste command must carry the token in a header. If it
// regresses to a bare curl, the documented flow 403s and someone will "fix" it
// by reopening the route.
test('the minted install command authenticates with an Authorization header', () => {
  const cluster = readFileSync(join(import.meta.dir, 'api/cluster.ts'), 'utf8');
  const line = cluster.split('\n').find((l) => l.includes('const installCmd'));
  expect(line, 'installCmd not found in cluster.ts').toBeDefined();
  expect(line).toContain('Authorization: Bearer');
  expect(line).toContain('/install.sh');
});
