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

// ── Directory mode ──────────────────────────────────────────────────────────
//
// Directory mode is the only mode a box whose disks are all already RAID1
// members backing `/` can ever be given, so it is the mode this installer is
// actually deployed in — and it is the mode where the script and the control
// plane have to agree on one number or an approval at the stated ceiling
// strands the install with a burned one-time token.

const installerSource = () =>
  readFileSync(resolve(import.meta.dir, '..', '..', '..', 'infra', 'scripts', 'install-storage-node.sh'), 'utf8');

function shellConstant(name: string): number {
  const m = installerSource().match(new RegExp(`^${name}=(\\d+)$`, 'm'));
  expect(m, `installer does not define ${name}`).not.toBeNull();
  return Number(m![1]);
}

function configDefault(key: string): number {
  // Read as SOURCE, not by importing config.ts: this file is deliberately
  // import-free (importing the registry boots a database pool) and the claim
  // being pinned is about the literal default a fresh control plane starts on.
  const src = readFileSync(join(import.meta.dir, 'config.ts'), 'utf8');
  const m = src.match(new RegExp(`'${key}':\\s*\\{[^}]*?\\bdefault:\\s*(\\d[\\d_]*)`));
  expect(m, `config.ts does not define ${key}`).not.toBeNull();
  return Number(m![1].replace(/_/g, ''));
}

test('the installer and the control plane hold back the same headroom', () => {
  expect(shellConstant('STORAGE_NODE_MIN_FREE_GIB')).toBe(configDefault('limits.storage_node_min_free_gib'));
  expect(shellConstant('STORAGE_NODE_MIN_FREE_PCT')).toBe(configDefault('limits.storage_node_min_free_pct'));
});

test('the installer and the control plane refuse the same too-small capacity', () => {
  // Only load-bearing on the max path, where the number is computed from a
  // filesystem rather than typed by an operator: a pool of a few kilobytes is
  // positive and is not a storage node. Read as source for the same reason
  // configDefault is — this file boots nothing.
  const src = readFileSync(join(import.meta.dir, 'api', 'storageNodes.ts'), 'utf8');
  const m = src.match(/STORAGE_NODE_MIN_CAPACITY_BYTES = (\d[\d_]*)/);
  expect(m, 'storageNodes.ts does not define STORAGE_NODE_MIN_CAPACITY_BYTES').not.toBeNull();
  expect(shellConstant('STORAGE_MIN_CAPACITY_BYTES')).toBe(Number(m![1].replace(/_/g, '')));
});

test('the max sentinel reaches the box as a plan field the box actually reads', () => {
  const script = installerSource();
  // The control plane emits capacity_mode only as 'max'; a plan that named a
  // number says nothing, so the two sides can be deployed in either order.
  expect(script).toContain("'CAPACITY_MODE': capacity_mode");
  expect(script).toContain('CAPACITY_MODE=plan');
  // The floor is the point of the whole feature: max resolves to the usable
  // pool, which is what both reserves have already come off.
  expect(script).toMatch(/if \[ "\$CAPACITY_MODE" = max \]; then/);
  expect(script).not.toMatch(/STORAGE_NODE_MIN_FREE_(GIB|PCT)=0\b/);
});

test('directory mode adds no secret, no env interpolation and no new argv token', () => {
  const script = installerSource();
  // The credentials still arrive only in the register response, over TLS.
  // The register route is /internal/storage-nodes/register, NOT
  // /enrollment/register: it is the one endpoint of the flow that is not under
  // the enrollment prefix, storageConfinement's allow-list names it that way,
  // and a mint response advertises it that way. The installer posted to the
  // prefixed path and was 403ed by the confinement layer before it ever
  // reached a handler — after the disk had been prepared and the binary
  // installed. Pinned here so the two cannot drift apart again.
  expect(script).toContain('/internal/storage-nodes/register');
  expect(script).not.toContain('/internal/storage-nodes/enrollment/register');
  // Nothing the script embeds may be read out of this control plane's own
  // environment: the file is served byte-verbatim to anyone who asks for it.
  expect(/\$\{?PT_S3_|\$\{?AWS_|\$\{?SCW_/.test(script)).toBe(false);
  // The only env this script reads is what phase 1 wrote to the non-secret
  // enroll env file, which carries a URL, a node name and a listen address.
  const envReads = [...script.matchAll(/PT_STORAGE_ENROLL_[A-Z_]+/g)].map((m) => m[0]);
  expect(new Set(envReads)).toEqual(new Set([
    'PT_STORAGE_ENROLL_CONTROL_PLANE_URL',
    'PT_STORAGE_ENROLL_NODE_NAME',
    'PT_STORAGE_ENROLL_LISTEN',
  ]));
});

test('the directory path contains no formatting call at all', () => {
  const script = installerSource();
  // The executable half of this claim — stubbing mkfs/mount/wipefs and
  // asserting they are never invoked — is
  // infra/test/install-storage-node-directory.test.sh. This is the structural
  // half: the functions the directory branch runs must not even mention the
  // destructive toolchain, so a future edit cannot quietly add a call site.
  const fn = (name: string, end: string) =>
    script.slice(script.indexOf(`\n${name}() {`), script.indexOf(end));
  const directoryPath = [
    fn('validate_directory_target', '\n# The non-destructive counterpart'),
    fn('prepare_directory', '\n# Create every missing ancestor'),
    script.slice(script.indexOf('    directory)'), script.indexOf('    *) die "plan names an unknown target kind')),
  ].join('\n');
  expect(directoryPath.length).toBeGreaterThan(500);
  for (const destructive of ['mkfs', 'wipefs', 'fstab', 'blkid', 'mount -o', 'mount "']) {
    expect(directoryPath.includes(destructive), `the directory path mentions ${destructive}`).toBe(false);
  }
  // And it does create exactly the things it is supposed to.
  expect(directoryPath).toContain('install -d -m 0755 -o root -g root "$data_root"');
  expect(directoryPath).toContain('write_enrollment_marker "$data_root" unenrolled');
});

test('directory mode disarms the boot-drift guard rather than pointing it at an OS filesystem', () => {
  const script = installerSource();
  // storageguard.go treats an empty PT_STORAGE_GUARD_MOUNT as "this node never
  // claimed a filesystem" and passes. Pointing it at the OS root instead would
  // fail its own os-role-path check on every heartbeat, forever.
  expect(script).toContain('PT_STORAGE_GUARD_MOUNT=$GUARD_MOUNT');
  const prepareDirectory = script.slice(script.indexOf('\nprepare_directory() {'), script.indexOf('\n# Create every missing ancestor'));
  expect(prepareDirectory).toContain("GUARD_MOUNT=''");
});
