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
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  // An operator-exported PT_INTERNAL_IP survives when HOST_IP is unset (not clobbered with '').
  expect(INSTALL).toContain(String.raw`PT_INTERNAL_IP="\${PT_HOST_IP:-\${PT_INTERNAL_IP:-}}" \\`);
  // announce: internalIp only when set (an empty one would store '' not NULL).
  expect(INSTALL).toContain(String.raw`if [ -n "\$PT_HOST_IP" ]; then HOST_IP_JSON='"internalIp":"'"\$PT_HOST_IP"'",'; fi`);
  expect(INSTALL).toContain(String.raw`"publicIp":"\$(detect_public_ip)",\$HOST_IP_JSON`);
  // host.env: post-reboot host-agent registers with it instead of auto-detecting.
  const envAppend = INSTALL.indexOf(String.raw`printf 'PUBLIC_IP=%s\\nPT_INTERNAL_IP=%s\\n' "\$PT_HOST_IP" "\$PT_HOST_IP" >> /etc/platinum/host.env`);
  expect(envAppend).toBeGreaterThan(INSTALL.indexOf('cat > /etc/platinum/host.env <<EOF'));
  expect(INSTALL.slice(envAppend - 200, envAppend)).toContain(String.raw`if [ -n "\$PT_HOST_IP" ]; then`);
  expect(envAppend).toBeLessThan(INSTALL.indexOf('chmod 0600 /etc/platinum/host.env'));
});

test('an operator-exported PT_INTERNAL_IP lands in host.env, so registration matches the cert SAN', () => {
  const start = INSTALL.indexOf(String.raw`if [ -n "\$PT_HOST_IP" ]; then
  printf 'PUBLIC_IP=`);
  const end = INSTALL.indexOf('chmod 0600 /etc/platinum/host.env');
  expect(start).toBeGreaterThan(-1);
  // Render the block as bash sees it, then run it against a temp host.env.
  const block = INSTALL.slice(start, end).replace(/\\\$/g, '$').replace(/\\\\n/g, '\\n');
  const run = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'hostenv-'));
    const file = join(dir, 'host.env');
    writeFileSync(file, '');
    Bun.spawnSync(['bash', '-c', block.replaceAll('/etc/platinum/host.env', file)], { env: { PATH: process.env.PATH ?? '', ...env } });
    const out = readFileSync(file, 'utf8');
    rmSync(dir, { recursive: true, force: true });
    return out;
  };
  expect(run({ PT_HOST_IP: '', PT_INTERNAL_IP: '172.16.4.14' })).toBe('PT_INTERNAL_IP=172.16.4.14\n');
  expect(run({ PT_HOST_IP: '100.64.0.7', PT_INTERNAL_IP: '172.16.4.14' })).toBe('PUBLIC_IP=100.64.0.7\nPT_INTERNAL_IP=100.64.0.7\n');
  expect(run({ PT_HOST_IP: '' })).toBe('');
});

test('a CP on a private address registers the host with its address on the route to the CP', () => {
  const start = INSTALL.indexOf('PT_HOST_IP_FROM="explicit');
  const end = INSTALL.indexOf('echo "[install] Platinum host installer"');
  expect(start).toBeGreaterThan(-1);
  const run = (cpIp: string, src: string, env: Record<string, string> = {}) => {
    // Render the block as bash sees it, with a stub `ip`.
    const block = INSTALL.slice(start, end).replaceAll("${vsockEnabled ? cpIp : ''}", cpIp).replace(/\\\$/g, '$').replace(/\\\\/g, '\\');
    const ip = `ip() { echo "$5 via 10.0.0.1 dev eth0 src ${src} uid 0 \\ cache"; }\n`;
    return Bun.spawnSync(['bash', '-euc', `${ip}PT_HOST_IP="\${PT_HOST_IP:-}"\n${block}\necho "$PT_HOST_IP"`], { env: { PATH: process.env.PATH ?? '', ...env } }).stdout.toString().trim();
  };
  expect(run('10.77.0.1', '10.77.0.2')).toBe('10.77.0.2');
  expect(run('100.64.0.1', '100.101.2.3')).toBe('100.101.2.3');
  // A public CP, no CP address, or a public route: public-IP auto-detect, as before.
  expect(run('203.0.113.9', '10.77.0.2')).toBe('');
  expect(run('', '10.77.0.2')).toBe('');
  expect(run('10.77.0.1', '203.0.113.7')).toBe('');
  // An address the operator gave always wins.
  expect(run('10.77.0.1', '10.77.0.2', { PT_HOST_IP: '10.9.9.9' })).toBe('10.9.9.9');
  expect(run('10.77.0.1', '10.77.0.2', { PT_INTERNAL_IP: '10.9.9.9' })).toBe('');
});

// Only the first host of a control plane without dist/vmlinux stages its own kernel
// (no fleet kernel exists yet); every later one stages the fleet's or stops
// (installGuestKernel.guards.test.ts).
test('the first host without a bundled vmlinux stages the GRUB-pinned kernel, not uname -r', () => {
  const start = INSTALL.indexOf('    PINNED_KVER=');
  const end = INSTALL.indexOf('\n    fi\n', INSTALL.indexOf('    if [ -n "\\$PINNED_KVER" ]')) + '\n    fi'.length;
  expect(start).toBeGreaterThan(-1);
  // Render the block as bash sees it, against a temp root with a stub get-vmlinux.sh.
  const block = INSTALL.slice(start, end).replace(/\\\$/g, '$').replace(/\\\\/g, '\\');
  const run = (grubDefault: string | null, bootKver: string | null) => {
    const dir = mkdtempSync(join(tmpdir(), 'guestk-'));
    mkdirSync(join(dir, 'infra', 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'boot'));
    writeFileSync(join(dir, 'infra', 'scripts', 'get-vmlinux.sh'), 'printf "GV=%s\\n" "${PT_GUEST_KVER:-uname}"\n');
    writeFileSync(join(dir, 'grub'), grubDefault === null ? '' : `GRUB_DEFAULT="${grubDefault}"\n`);
    if (bootKver) writeFileSync(join(dir, 'boot', `vmlinuz-${bootKver}`), '');
    const script = block.replaceAll('/etc/default/grub', join(dir, 'grub')).replaceAll('"/boot/', `"${dir}/boot/`);
    const out = Bun.spawnSync(['bash', '-c', script], { cwd: dir }).stdout.toString();
    rmSync(dir, { recursive: true, force: true });
    return out.match(/^GV=(.*)$/m)?.[1] ?? out;
  };
  const pinned = 'Advanced options for Ubuntu>Ubuntu, with Linux 6.8.0-88-generic';
  expect(run(pinned, '6.8.0-88-generic')).toBe('6.8.0-88-generic');
  // Pinned in GRUB but not installed (pin fell back) → the old behavior.
  expect(run(pinned, null)).toBe('uname');
  expect(run(null, null)).toBe('uname');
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

test('the preflight purges every spare kernel only when dpkg --configure -a ran OUT OF SPACE', () => {
  const code = PREFLIGHT.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  const all = code.indexOf('cleanup all');
  expect(all).toBeGreaterThan(-1);
  expect(code.indexOf('cleanup all', all + 1)).toBe(-1);
  // The non-space branch exits before it; the ENOSPC classifier gates it.
  const gate = code.lastIndexOf('if ! enospc; then', all);
  expect(gate).toBeGreaterThan(-1);
  expect(code.slice(gate, all)).toContain('exit 21');
  expect(code).toContain("grep -qiE 'No space left on device|not enough (free )?space'");
});

test('01-bootstrap.sh runs the preflight before its own first apt-get (host-install.sh path)', () => {
  const at = BOOTSTRAP.indexOf('bash "$BOOT_PREFLIGHT"');
  expect(at).toBeGreaterThan(-1);
  expect(at).toBeLessThan(BOOTSTRAP.search(/\napt-get /));
});

test('the vsock stage passes HOST_IP as PT_INTERNAL_IP, else keeps an operator-exported one', () => {
  const m = INSTALL.match(/\n  (PT_INTERNAL_IP="[^\n]*") \\\\\n  bash infra\/scripts\/setup-vsock-rpc\.sh/);
  expect(m, 'PT_INTERNAL_IP prefix of the setup-vsock-rpc.sh call').not.toBeNull();
  // Un-escape the template literal (\$ → $) and run the exact assignment prefix.
  const assign = m![1].replace(/\\\$/g, '$');
  const run = (env: Record<string, string>) => Bun.spawnSync(['bash', '-c', `${assign} bash -c 'printf %s "$PT_INTERNAL_IP"'`],
    { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } }).stdout.toString();
  expect(run({ PT_HOST_IP: '100.64.0.7' })).toBe('100.64.0.7');
  expect(run({ PT_HOST_IP: '', PT_INTERNAL_IP: '10.0.0.9' })).toBe('10.0.0.9');
  expect(run({ PT_HOST_IP: '100.64.0.7', PT_INTERNAL_IP: '10.0.0.9' })).toBe('100.64.0.7');
  expect(run({ PT_HOST_IP: '' })).toBe('');
});

test('setup-vsock-rpc.sh regenerates the :18048 cert when its SAN lacks a wanted IP, keeps it otherwise', () => {
  const T = mkdtempSync(join(tmpdir(), 'vsock-san-'));
  try {
    const bin = join(T, 'bin'); mkdirSync(bin);
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    stub('id', 'echo 0');
    stub('nft', 'echo "jump vsock_rpc"; exit 0');
    stub('curl', 'exit 7');           // no network: PUBLIC_IP is given explicitly
    const tls = join(T, 'tls');
    const crt = join(tls, 'host-vsock.crt');
    const run = (extra: Record<string, string>) => {
      const r = Bun.spawnSync(['bash', join(REPO, 'infra', 'scripts', 'setup-vsock-rpc.sh')], {
        env: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, PT_VSOCK_RPC_TOKEN: 't', PT_CP_IP: '100.64.0.1',
          PT_VSOCK_TLS_DIR: tls, PT_NFTABLES_CONF: join(T, 'nftables.conf'), PUBLIC_IP: '203.0.113.5', ...extra },
      });
      const out = r.stdout.toString() + r.stderr.toString();
      expect(r.exitCode, out).toBe(0);
      return out;
    };
    const san = () => Bun.spawnSync(['openssl', 'x509', '-in', crt, '-noout', '-text']).stdout.toString()
      .match(/IP Address:[0-9a-fA-F.:]+/g)?.map((x) => x.slice('IP Address:'.length)).sort() ?? [];

    expect(run({})).toContain('generated');
    expect(san()).toEqual(['127.0.0.1', '203.0.113.5']);
    const first = readFileSync(crt, 'utf8');

    // Same SAN set → kept byte-for-byte (no CP trust-bundle churn on re-runs).
    expect(run({})).toContain('keeping existing');
    expect(readFileSync(crt, 'utf8')).toBe(first);

    // Re-run that adds HOST_IP for a private CP → regenerated with it in the SAN.
    const out = run({ PT_INTERNAL_IP: '100.64.0.7' });
    expect(out).toContain('SAN lacks 100.64.0.7');
    expect(san()).toEqual(['100.64.0.7', '127.0.0.1', '203.0.113.5']);
    const second = readFileSync(crt, 'utf8');
    expect(second).not.toBe(first);

    // …and stable again afterwards; a SUBSET of the SAN (internal IP unset) also keeps it.
    expect(run({ PT_INTERNAL_IP: '100.64.0.7' })).toContain('keeping existing');
    expect(run({})).toContain('keeping existing');
    expect(readFileSync(crt, 'utf8')).toBe(second);

    // A changed public IP is not covered either → regenerated.
    expect(run({ PUBLIC_IP: '198.51.100.9', PT_INTERNAL_IP: '100.64.0.7' })).toContain('SAN lacks 198.51.100.9');
    expect(san()).toEqual(['100.64.0.7', '127.0.0.1', '198.51.100.9']);
  } finally {
    rmSync(T, { recursive: true, force: true });
  }
});

test('install.sh replaces the bundle tree instead of extracting over a previous install', () => {
  const i = SRC.indexOf('tar xzf "$BUNDLE_FILE" -C "$INSTALL_DIR"');
  expect(i).toBeGreaterThan(0);
  const before = SRC.slice(Math.max(0, i - 800), i);
  expect(before).toContain(`case "$INSTALL_DIR" in /|"")`);
  const rm = before.slice(before.indexOf('rm -rf "$INSTALL_DIR/')).replace(/\\\\\n\s*/g, ' ');
  const removed = [...rm.matchAll(/"\$INSTALL_DIR\/([^"]+)"/g)].map((m) => m[1]).sort();
  // Exactly what the bundle ships (the tar call that builds it), nothing else:
  // host.env, data dirs and apps/edge/node_modules are not in the bundle.
  const tarAt = SRC.indexOf("'tar', '-czf', bundlePath,");
  const tarCall = SRC.slice(tarAt, SRC.indexOf(']);', tarAt));
  const shipped = [...tarCall.replace(/\/\/[^\n]*/g, '').matchAll(/'\.\/([^']+)'/g)].map((m) => m[1]).sort();
  expect(shipped).toContain('infra');
  expect(removed).toEqual(shipped);
});

test('setup-vsock-rpc.sh also allows the CP private IPs that are on-link on the host private interface', () => {
  const T = mkdtempSync(join(tmpdir(), 'vsock-cppriv-'));
  try {
    const bin = join(T, 'bin'); mkdirSync(bin);
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    const calls = join(T, 'nft.calls');
    stub('id', 'echo 0');
    stub('curl', 'exit 7');
    stub('nft', [`echo "$*" >> '${calls}'`, 'case "$*" in *"list chain inet platinum_filter input"*) echo "jump vsock_rpc";; esac', 'exit 0'].join('\n'));
    // pn0 holds 172.16.4.14/22: 172.16.4.2 is on-link there, 172.17.0.1 leaves via the
    // default gateway, 10.42.0.1 is the sandbox bridge.
    stub('ip', [
      'case "$*" in',
      '  "-o -4 addr show") echo "3: pn0    inet 172.16.4.14/22 brd 172.16.7.255 scope global pn0";;',
      '  "-o -4 route get 172.16.4.2") echo "172.16.4.2 dev pn0 src 172.16.4.14 uid 0 \\\\    cache ";;',
      '  "-o -4 route get 172.17.0.1") echo "172.17.0.1 via 51.158.248.1 dev eth0 src 51.158.248.138 uid 0 \\\\    cache ";;',
      '  "-o -4 route get 10.42.0.1") echo "10.42.0.1 dev pt-br0 src 10.42.0.254 uid 0 \\\\    cache ";;',
      'esac',
    ].join('\n'));
    const conf = join(T, 'nftables.conf');
    const run = (extra: Record<string, string>) => {
      writeFileSync(calls, '');
      writeFileSync(conf, '');
      const r = Bun.spawnSync(['bash', join(REPO, 'infra', 'scripts', 'setup-vsock-rpc.sh')], {
        env: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, PT_VSOCK_RPC_TOKEN: 't', PT_CP_IP: '51.158.243.127',
          PT_VSOCK_TLS_DIR: join(T, 'tls'), PT_NFTABLES_CONF: conf, PUBLIC_IP: '51.158.248.138', ...extra },
      });
      expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
      return { live: readFileSync(calls, 'utf8'), file: readFileSync(conf, 'utf8') };
    };

    const on = run({ PT_INTERNAL_IP: '172.16.4.14', PT_CP_PRIVATE_IPS: '172.16.4.2 172.17.0.1 10.42.0.1' });
    for (const out of [on.live, on.file]) {
      expect(out).toContain('ip saddr 51.158.243.127 accept');
      expect(out).toContain('ip saddr 172.16.4.2 accept');
      expect(out).not.toContain('172.17.0.1 accept');
      expect(out).not.toContain('10.42.0.1 accept');
    }
    // The accepts come before the chain's drop, live and persisted.
    expect(on.live.indexOf('172.16.4.2 accept')).toBeLessThan(on.live.indexOf('vsock_rpc drop'));
    expect(on.file.indexOf('172.16.4.2 accept')).toBeLessThan(on.file.indexOf('        drop'));

    // No private network on this host: only the CP public IP, as before.
    const off = run({ PT_CP_PRIVATE_IPS: '172.16.4.2' });
    expect(off.live).toContain('ip saddr 51.158.243.127 accept');
    expect(off.live).not.toContain('172.16.4.2 accept');
    expect(off.file).not.toContain('172.16.4.2 accept');
  } finally {
    rmSync(T, { recursive: true, force: true });
  }
});

test('the installer passes the CP private IPs to setup-vsock-rpc.sh', () => {
  expect(INSTALL).toContain(`PT_CP_PRIVATE_IPS='\${cpPrivateIps}'`);
});

test('setup-vsock-rpc.sh persists only its own block on top of the base ruleset, never a ruleset dump', () => {
  const T = mkdtempSync(join(tmpdir(), 'vsock-nft-'));
  try {
    const bin = join(T, 'bin'); mkdirSync(bin);
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    stub('id', 'echo 0');
    // The live ruleset holds an iptables-nft rule, as on a host running Tailscale or
    // Docker; a dump of it would not load at boot. The input chain is printed in
    // pieces with lines after each match: under pipefail a `grep -q` that exits on the
    // match SIGPIPEs the writer and fails the pipeline (roll 4, try 1).
    const calls = join(T, 'nft.calls');
    stub('nft', [
      `echo "$*" >> '${calls}'`,
      'case "$*" in',
      '  "list ruleset") echo \'table ip nat { chain POSTROUTING { xt target "MASQUERADE" } }\' ;;',
      '  *"list chain inet platinum_filter input"*) echo "tcp dport 18048 jump vsock_rpc # handle 12"; sleep 0.05; echo "ct state new drop # handle 9"; sleep 0.05; echo "}" ;;',
      'esac',
      'exit 0',
    ].join('\n'));
    stub('curl', 'exit 7');
    const conf = join(T, 'nftables.conf');
    const base = readFileSync(join(REPO, 'infra', 'scripts', 'nftables-base.nft'), 'utf8');
    const run = (cp: string) => {
      const r = Bun.spawnSync(['bash', join(REPO, 'infra', 'scripts', 'setup-vsock-rpc.sh')], {
        env: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, PT_VSOCK_RPC_TOKEN: 't', PT_CP_IP: cp,
          PT_VSOCK_TLS_DIR: join(T, 'tls'), PT_NFTABLES_CONF: conf, PUBLIC_IP: '203.0.113.5' },
      });
      expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
      return readFileSync(conf, 'utf8');
    };
    const count = (s: string, needle: string) => s.split(needle).length - 1;
    const check = (out: string, cp: string) => {
      expect(out.startsWith('#!/usr/sbin/nft -f\n# BEGIN pt-vsock-rpc')).toBe(true);
      expect(out).not.toMatch(/^\s*flush ruleset/m);
      expect(out).not.toContain('xt target');
      expect(count(out, '# BEGIN pt-vsock-rpc')).toBe(1);
      expect(count(out, 'jump vsock_rpc')).toBe(1);
      expect(out).toContain(`ip saddr ${cp} accept`);
      // The jump is declared before the base input chain's default-deny.
      expect(out.indexOf('jump vsock_rpc')).toBeLessThan(out.indexOf('ct state new drop'));
      // The base ruleset follows the block unchanged.
      expect(out.endsWith(base.replace(/^#!.*\n/, ''))).toBe(true);
    };

    writeFileSync(conf, base);
    check(run('198.51.100.1'), '198.51.100.1');
    // A re-run with a new control-plane address rewrites the block in place.
    const again = run('198.51.100.2');
    check(again, '198.51.100.2');
    expect(again).not.toContain('198.51.100.1');
    // The live chain already jumps, so no second jump goes in.
    expect(readFileSync(calls, 'utf8')).not.toMatch(/rule inet platinum_filter input/);

    // A file an older version wrote (`flush ruleset` + the whole live ruleset) is
    // replaced by the base ruleset.
    writeFileSync(conf, '#!/usr/sbin/nft -f\nflush ruleset\ntable ip nat {\n  chain POSTROUTING {\n    xt target "MASQUERADE"\n  }\n}\ntable inet platinum_filter {\n  chain vsock_rpc {\n    drop\n  }\n}\n');
    check(run('198.51.100.3'), '198.51.100.3');

    // After a reboot on such a file nftables.service failed, so the live input chain
    // lacks the base default-deny. The dump's own default-deny still brings the base
    // ruleset back, not the block alone.
    stub('nft', [
      'case "$*" in',
      '  *"list chain inet platinum_filter input"*) echo "tcp dport 18048 jump vsock_rpc # handle 3" ;;',
      'esac',
      'exit 0',
    ].join('\n'));
    writeFileSync(conf, '#!/usr/sbin/nft -f\nflush ruleset\ntable ip nat {\n  chain POSTROUTING {\n    xt target "MASQUERADE"\n  }\n}\ntable inet platinum_filter {\n  chain input {\n    ct state new drop\n  }\n  chain vsock_rpc {\n    drop\n  }\n}\n');
    check(run('198.51.100.5'), '198.51.100.5');

    // The distro default file's `flush ruleset` is disabled, not left to wipe the block.
    writeFileSync(conf, '#!/usr/sbin/nft -f\n\nflush ruleset\n\ntable inet filter {\n}\n');
    const distro = run('198.51.100.4');
    expect(distro).not.toMatch(/^\s*flush ruleset/m);
    expect(distro).toContain('table inet filter');
  } finally {
    rmSync(T, { recursive: true, force: true });
  }
});

test('01-bootstrap.sh installs the shared base ruleset instead of an inline copy', () => {
  expect(BOOTSTRAP).toContain('install -m 0600 "$(dirname "$0")/scripts/nftables-base.nft" /etc/nftables.conf');
  expect(BOOTSTRAP).not.toContain("cat > /etc/nftables.conf");
});

test('no host script persists `flush ruleset` or a dump of the live ruleset', () => {
  const { readdirSync, statSync } = require('node:fs') as typeof import('node:fs');
  for (const dir of [join(REPO, 'infra'), join(REPO, 'infra', 'scripts')]) {
    for (const f of readdirSync(dir)) {
      const file = join(dir, f);
      if (!statSync(file).isFile() || !/\.(sh|nft)$/.test(f)) continue;
      const src = readFileSync(file, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
      expect(src, f).not.toMatch(/nft list ruleset[^\n]*>|printf[^\n]*flush ruleset/);
      expect(src, f).not.toMatch(/^\s*flush ruleset/m);
    }
  }
});

// A host on the machine that also runs the Compose control plane: Caddy holds :80,
// so the edge listens on PT_EDGE_PORT. That port is the control plane's alone, like
// :18048, and the base ruleset accepts 8080 from anyone, so its jump goes FIRST in the
// chain, live and at boot. Loopback is exempt (the installer probes the edge there).
// :80, unset or explicit, is left exactly as before.
test('setup-vsock-rpc.sh firewalls a non-80 edge port to the control plane and leaves :80 alone', () => {
  const T = mkdtempSync(join(tmpdir(), 'vsock-edge-'));
  try {
    const bin = join(T, 'bin'); mkdirSync(bin);
    const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    const calls = join(T, 'nft.calls');
    stub('id', 'echo 0');
    stub('curl', 'exit 7');
    stub('nft', [`echo "$*" >> '${calls}'`,
      'case "$*" in *"list chain inet platinum_filter input"*) echo "tcp dport {22, 80, 443, 3000, 8080} accept # handle 7"; echo "ct state new drop # handle 9" ;; esac',
      'exit 0'].join('\n'));
    const conf = join(T, 'nftables.conf');
    const base = readFileSync(join(REPO, 'infra', 'scripts', 'nftables-base.nft'), 'utf8');
    const run = (env: Record<string, string>) => {
      writeFileSync(calls, '');
      writeFileSync(conf, base);
      const r = Bun.spawnSync(['bash', join(REPO, 'infra', 'scripts', 'setup-vsock-rpc.sh')], {
        env: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, PT_VSOCK_RPC_TOKEN: 't', PT_CP_IP: '172.31.250.10',
          PT_VSOCK_TLS_DIR: join(T, 'tls'), PT_NFTABLES_CONF: conf, PUBLIC_IP: '203.0.113.5', ...env },
      });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(),
        live: readFileSync(calls, 'utf8'), file: readFileSync(conf, 'utf8') };
    };

    const edge = run({ PT_EDGE_PORT: '8080' });
    expect(edge.code, edge.out).toBe(0);
    // Live: inserted at the top of the chain (no handle), above the base accept of 8080.
    expect(edge.live).toContain('insert rule inet platinum_filter input iifname != "lo" tcp dport 8080 jump vsock_rpc\n');
    expect(edge.live).toContain('insert rule inet platinum_filter input handle 9 tcp dport 18048 jump vsock_rpc');
    expect(edge.live).toContain('ip saddr 172.31.250.10 accept');
    // At boot: the block's input chain jumps for 8080 before the base ruleset's accept.
    const jump = edge.file.indexOf('iifname != "lo" tcp dport 8080 jump vsock_rpc comment "pt-vsock-rpc-edge"');
    expect(jump).toBeGreaterThan(-1);
    expect(jump).toBeLessThan(edge.file.indexOf('tcp dport {22, 80, 443, 3000, 8080} accept'));
    expect(edge.file).toContain('ip saddr 172.31.250.10 accept');
    expect(edge.out).toContain('firewalled :18048 and :8080 to 172.31.250.10');

    // :80, unset or explicit: no edge rule, and the same commands and file either way.
    const unset = run({});
    const eighty = run({ PT_EDGE_PORT: '80' });
    for (const r of [unset, eighty]) {
      expect(r.code, r.out).toBe(0);
      expect(r.live).not.toContain('iifname');
      expect(r.file).not.toContain('pt-vsock-rpc-edge');
      expect(r.out).toContain('firewalled :18048 to 172.31.250.10 +');
    }
    expect(eighty.live).toBe(unset.live);
    expect(eighty.file).toBe(unset.file);

    // A port that is not one fails before any rule is written.
    const bad = run({ PT_EDGE_PORT: '80; reboot' });
    expect(bad.code).not.toBe(0);
    expect(bad.live).toBe('');
  } finally {
    rmSync(T, { recursive: true, force: true });
  }
});
