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
  'EDGE_HMAC_SECRET',
  'PT_EDGE_DATABASE_URL',
  'DATABASE_URL',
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

test('generated installer never prints the bootstrap token or a prefix', () => {
  const body = handlerBody('/install.sh');
  // The token is necessarily referenced for authenticated requests and the
  // root-only EnvironmentFile, but it must never flow to stdout/stderr. This
  // specifically catches the tempting `${TOKEN:0:12}` progress diagnostic.
  expect(body).not.toContain('${TOKEN:0:');
  expect(body).not.toMatch(/\b(?:echo|printf)\b[^\n]*(?:\$TOKEN|\$\{TOKEN)/);
  expect(body).not.toMatch(/\[install\][^\n]*\btoken\b/i);
});

test('generated installer installs the host-agent failure alert unit', () => {
  const body = handlerBody('/install.sh');
  expect(body).toContain('infra/systemd/platinum-host-agent-alert.service');
  expect(body).toContain('/etc/systemd/system/');
});

test('private health exposes rollout metadata without coupling API health to the optional installer', () => {
  const start = SRC.indexOf('const healthPort =');
  const end = SRC.indexOf('// Graceful shutdown.', start);
  const body = SRC.slice(start, end);
  expect(body).toContain('sourceVersion: SOURCE_VERSION');
  expect(body).not.toContain('INSTALL_BUNDLE_SNAPSHOT');
  expect(body).not.toContain("status: 'install_bundle_unavailable'");
});

test('generated installer binds both load-balanced downloads to one exact artifact', () => {
  const script = handlerBody('/install.sh');
  const bundle = handlerBody('/install/source.tar.gz');
  expect(script).toContain('X-Platinum-Expected-Version: $EXPECTED_SOURCE_VERSION');
  expect(script).toContain('RESPONSE_VERSION');
  expect(script).toContain('ARCHIVE_VERSION');
  expect(script).toContain('AGENT_VERSION=');
  expect(script).toContain('[ "$AGENT_VERSION" = "$EXPECTED_SOURCE_VERSION" ]');
  expect(script).not.toContain('| tar xz -C "$INSTALL_DIR"');
  expect(bundle).toContain("c.req.header('x-platinum-expected-version')");
  expect(bundle).toContain('INSTALL_BUNDLE_SNAPSHOT.path');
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

// The edge proxy (:80) is what every preview URL and exposed port on a host
// goes through. The one-command path shipped none (prod node-4, 2026-08-03:
// a schedulable host with a dead :80), so pin the three parts that make a
// fresh host complete: the edge sources travel in the bundle, the install
// gates on :80 BEFORE the host-agent unit is enabled, and the per-host key
// the agent adopts post-register is synced into the edge env.
test('/install.sh brings up the edge proxy before the host-agent is enabled', () => {
  const body = handlerBody('/install.sh');
  const edgeAt = body.indexOf('stage "6c/10 edge-proxy');
  const agentAt = body.indexOf('stage "7/10 systemd unit + enable');
  expect(edgeAt).toBeGreaterThan(-1);
  expect(agentAt).toBeGreaterThan(edgeAt);
  const edgeStage = body.slice(edgeAt, agentAt);
  expect(edgeStage).toContain('infra/scripts/install-host-bun.sh');
  expect(edgeStage).toContain('--frozen-lockfile');
  expect(edgeStage).toContain('render-edge-env.sh');
  expect(edgeStage).toContain('platinum-edge-env-sync.service');
  expect(edgeStage).toContain('exit 15');
  // Gated on the port the edge is configured with (PT_EDGE_PORT, 80 on the fleet),
  // never a fixed :80 another listener may hold (Caddy, on a one-machine install).
  expect(edgeStage).toContain("ss -ltn | grep -qE ':${edgePort}[[:space:]]'");
  expect(edgeStage).toContain('EDGE_PORT=${edgePort}');
  expect(edgeStage).not.toContain("':80[[:space:]]'");
});

// The edge port reaches setup-vsock-rpc.sh only when it is not 80, so the fleet's
// install script stays what it was.
test('/install.sh passes a non-80 edge port to setup-vsock-rpc.sh, and nothing at 80', () => {
  const body = handlerBody('/install.sh');
  expect(body).toContain("${edgePort === 80 ? '' : ` PT_EDGE_PORT='${edgePort}'`}");
  expect(body).toContain('const edgePort = edgeListenPort();');
});

test('/install.sh forwards the CP observability env into host.env', () => {
  const body = handlerBody('/install.sh');
  for (const k of ['PT_SENTRY_DSN', 'PT_SENTRY_ENV', 'PT_ONFAILURE_URL']) {
    expect(body).toContain(`['${k}',`);
  }
});

test('the host bundle carries the edge proxy sources', () => {
  const src = SRC;
  const tar = src.slice(src.indexOf("'tar', '-czf', bundlePath"), src.indexOf("if (proc.exitCode !== 0) throw new Error(`tar exited"));
  expect(tar).toContain("'./apps/edge/package.json', './apps/edge/bun.lock', './apps/edge/tsconfig.json', './apps/edge/src'");
});

// A one-command host must enforce anti-spoof from its first boot: without the
// line, l2Mode() reads 'audit', secretsCapability() is false and every
// /secrets/lease on the host answers 503 (prod node-5/6, 2026-09-16).
test('/install.sh writes PT_L2_ISOLATION=enforce into host.env', () => {
  const body = handlerBody('/install.sh');
  const envAt = body.indexOf('cat > /etc/platinum/host.env <<EOF');
  const envEnd = body.indexOf('EOF', envAt + 40);
  expect(envAt).toBeGreaterThan(-1);
  expect(body.slice(envAt, envEnd)).toContain('PT_L2_ISOLATION=enforce');
});
