// Source-level guards for two /install.sh robustness fixes (same style and the
// same reason as installGate.guards.test.ts: server.ts boots the whole control
// plane on import, so the handler cannot be mounted in isolation).
//
// 1. Private / tailnet control planes. The script used to hard-wire both ends of
//    the :18048 channel to auto-detected PUBLIC addresses: PT_CP_IP from the CP's
//    ipify egress IP (the host's firewall allow rule) and the host's own address
//    from ipify (cert SAN, registration). A CP reachable only on a tailnet dials
//    hosts from its tailnet IP, so every probe was dropped (test rig 2026-10-14,
//    "[host-health] CP->…:18048 probe failed"). Now PT_CP_ADVERTISE_IP (CP env)
//    and HOST_IP (5th arg / PT_HOST_IP) override; unset = exactly today.
// 2. A full /boot aborted the install at its first apt-get (pending mkinitramfs
//    hit ENOSPC). infra/scripts/boot-space-preflight.sh now runs first, inlined.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const REPO = join(import.meta.dir, '..', '..', '..');
const PREFLIGHT = readFileSync(join(REPO, 'infra', 'scripts', 'boot-space-preflight.sh'), 'utf8');
const BOOTSTRAP = readFileSync(join(REPO, 'infra', '01-bootstrap.sh'), 'utf8');

function handlerBody(route: string): string {
  const start = SRC.indexOf(`app.get('${route}'`);
  expect(start, `route ${route} not found in server.ts`).toBeGreaterThan(-1);
  const rest = SRC.slice(start + 1);
  const end = rest.search(/\napp\.(get|post|put|delete|all|use)\(/);
  return end === -1 ? rest : rest.slice(0, end);
}
const INSTALL = handlerBody('/install.sh');
const GATE_AT = INSTALL.indexOf('denyUnlessBootstrapped');

test('PT_CP_ADVERTISE_IP overrides the ipify CP address, read only after the bootstrap gate', () => {
  const at = INSTALL.indexOf('process.env.PT_CP_ADVERTISE_IP');
  expect(at).toBeGreaterThan(GATE_AT);
  // Explicit address first; the outbound ipify probe only when it is unset.
  expect(INSTALL).toContain('const cpIp = vsockToken ? (cpAdvertiseIp || await cpPublicIp()) : \'\';');
  // An invalid override still goes through the IPv4 check (no PT_CP_IP='garbage').
  expect(INSTALL).toMatch(/const vsockEnabled = !!vsockToken && \/\^\\d\+\\\.\\d\+\\\.\\d\+\\\.\\d\+\$\/\.test\(cpIp\);/);
});

test('HOST_IP comes from the 5th positional arg (sudo-safe) or PT_HOST_IP, and is IPv4-checked', () => {
  expect(INSTALL).toContain(String.raw`PT_HOST_IP="\${5:-\${PT_HOST_IP:-}}"`);
  expect(INSTALL).toContain('[REGION] [ZONE] [HOST_IP]');
  expect(INSTALL).toContain(String.raw`=~ ^[0-9]{1,3}(\\.[0-9]{1,3}){3}\$ ]]`);
});

test('detect_public_ip returns HOST_IP before any outbound detection', () => {
  const fn = INSTALL.slice(INSTALL.indexOf('detect_public_ip() {'));
  const firstLine = fn.split('\n')[1];
  expect(firstLine).toContain(String.raw`if [ -n "\$PT_HOST_IP" ]; then echo "\$PT_HOST_IP"; return 0; fi`);
  expect(fn.indexOf('api.ipify.org')).toBeGreaterThan(fn.indexOf('PT_HOST_IP'));
});

test('HOST_IP reaches the cert SAN, registration and host.env — and nothing changes when unset', () => {
  // :18048 cert SAN + the address the CP prefers for the probe.
  expect(INSTALL).toContain(String.raw`PT_INTERNAL_IP="\$PT_HOST_IP" \\`);
  // announce: internalIp only when set (an empty one would store '' not NULL).
  expect(INSTALL).toContain(String.raw`if [ -n "\$PT_HOST_IP" ]; then HOST_IP_JSON='"internalIp":"'"\$PT_HOST_IP"'",'; fi`);
  expect(INSTALL).toContain(String.raw`"publicIp":"\$(detect_public_ip)",\$HOST_IP_JSON`);
  // host.env: post-reboot host-agent registers with it instead of auto-detecting.
  const envAppend = INSTALL.indexOf(String.raw`printf 'PUBLIC_IP=%s\\nPT_INTERNAL_IP=%s\\n' "\$PT_HOST_IP" "\$PT_HOST_IP" >> /etc/platinum/host.env`);
  expect(envAppend).toBeGreaterThan(INSTALL.indexOf('cat > /etc/platinum/host.env <<EOF'));
  expect(INSTALL.slice(envAppend - 200, envAppend)).toContain(String.raw`if [ -n "\$PT_HOST_IP" ]; then`);
  expect(envAppend).toBeLessThan(INSTALL.indexOf('chmod 0600 /etc/platinum/host.env'));
});

test('the /boot preflight runs before the first apt-get of the one-command installer', () => {
  const body = INSTALL.slice(INSTALL.indexOf('const body = `'));
  const stageAt = body.indexOf('stage "0b/10 /boot space preflight"');
  expect(stageAt).toBeGreaterThan(-1);
  // First apt-get COMMAND (line start) — the pre-flight's "command -v apt-get" probe is not one.
  const firstAptAt = body.search(/\napt-get /);
  expect(firstAptAt).toBeGreaterThan(-1);
  expect(stageAt).toBeLessThan(firstAptAt);
  // Quoted heredoc: the embedded script is written byte-for-byte, never expanded.
  expect(body).toContain(String.raw`cat > "\$PT_BOOT_PREFLIGHT_SH" <<'PT_BOOT_PREFLIGHT_EOF'`);
  expect(body).toContain('${BOOT_SPACE_PREFLIGHT_SH}PT_BOOT_PREFLIGHT_EOF');
  // A child must not read the rest of the piped installer off stdin.
  expect(body).toContain(String.raw`bash "\$PT_BOOT_PREFLIGHT_SH" </dev/null`);
});

test('the inlined preflight cannot terminate its own heredoc early', () => {
  expect(PREFLIGHT.split('\n')).not.toContain('PT_BOOT_PREFLIGHT_EOF');
});

test('the preflight removes kernels only via dpkg, after a dry run, never through the apt resolver', () => {
  const code = PREFLIGHT.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  expect(code).not.toMatch(/apt-get\s+(-\S+\s+)*(purge|remove|autoremove)/);
  expect(code).toContain('dpkg --dry-run --force-hold --purge');
  // running, GRUB default and the fleet pin are always excluded.
  expect(code).toContain('case "$k" in "$RUNNING"|"$GRUB_KVER"|"$PIN_KVER") continue ;; esac');
  // Same default pin as pin-host-kernel.sh / 01-bootstrap.sh.
  expect(code).toContain('PIN_KVER="${PIN_KVER:-6.8.0-88-generic}"');
  expect(BOOTSTRAP).toContain('PIN_KVER="${PIN_KVER:-6.8.0-88-generic}"');
});

test('01-bootstrap.sh runs the preflight before its own first apt-get (host-install.sh path)', () => {
  const at = BOOTSTRAP.indexOf('bash "$BOOT_PREFLIGHT"');
  expect(at).toBeGreaterThan(-1);
  expect(at).toBeLessThan(BOOTSTRAP.search(/\napt-get /));
});
