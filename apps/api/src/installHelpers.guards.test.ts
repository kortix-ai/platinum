// Source-level guards (same style as installGate.guards.test.ts: server.ts boots
// the whole control plane on import). A host installed from /install.sh must get
// what a deploy-hosts.sh roll gives it: without pt-volfs it reports no volume
// support, and without the slices its VMs run with no memory or CPU limits.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const REPO = join(import.meta.dir, '..', '..', '..');

test('/install.sh gates a new host\'s edge to this lane\'s CP when EDGE_TRUSTED_PEERS is set', () => {
  expect(SRC).toContain("const edgeTrustedPeers = process.env.EDGE_TRUSTED_PEERS ?? '';");
  const edgeEnv = SRC.slice(SRC.indexOf('cat > /etc/platinum/edge-proxy.env <<EOF'));
  const body = edgeEnv.slice(0, edgeEnv.indexOf('chmod 0600 /etc/platinum/edge-proxy.env'));
  // Both or neither: enforce with no trusted peer would refuse the CP itself.
  expect(body).toContain('${edgeTrustedPeers ? `EDGE_TRUSTED_PEERS=${heredocLiteral(edgeTrustedPeers)}\\nEDGE_PEER_GATE=enforce\\n` : \'\'}');
});

test('the /install bundle carries pt-volfs, pt-ka and pt-sharedfs when the CP has them', () => {
  expect(SRC).toContain("for (const extra of ['pt-volfs', 'pt-ka', 'pt-sharedfs'])");
  const ship = readFileSync(join(REPO, 'infra', 'deploy-bundle.sh'), 'utf8');
  expect(ship).toContain('for b in pt-volfs pt-ka; do');
});

test('/install.sh installs pt-volfs, pt-ka and the VM slices', () => {
  expect(SRC).toContain('install -m 0755 "$INSTALL_DIR/bin/pt-volfs" /usr/local/bin/pt-volfs');
  expect(SRC).toContain('install -m 0755 "$INSTALL_DIR/bin/pt-ka" /var/platinum/data/builds/pt-ka');
  const unit = SRC.slice(SRC.indexOf('stage "7/10 systemd unit + enable"'));
  expect(unit.slice(0, 600)).toContain('infra/systemd/pt-vms.slice');
  expect(unit.slice(0, 600)).toContain('infra/systemd/pt-builds.slice');
  // pt-ka lands inside the XFS mount, so after 01-bootstrap.sh mounts it.
  expect(SRC.indexOf('bin/pt-ka" /var/platinum')).toBeGreaterThan(SRC.indexOf('PT_HOST_ROLE=sandbox bash infra/01-bootstrap.sh'));
});

test('/install.sh closes on the console or the admin hosts API, not a page that may not exist', () => {
  expect(SRC).toContain('`${appOrigin}/admin`');
  expect(SRC).toContain('/v1/admin/hosts');
  expect(SRC).toContain('Watch:  ${watchTarget}');
  expect(SRC).not.toContain('→ topology');
});

test('host-install.sh builds pt-volfs and pt-ka from source', () => {
  const sh = readFileSync(join(REPO, 'infra', 'scripts', 'host-install.sh'), 'utf8');
  expect(sh).toContain('libext2fs-dev');
  expect(sh).toContain('make -s -C hosts/host-agent/cmd/pt-volfs');
  expect(sh).toContain('(cd hosts/pt-ka && CGO_ENABLED=0 go build -o /var/platinum/data/builds/pt-ka .)');
});

test('/install.sh writes the fleet profile from the one list the roll gate reads', () => {
  expect(SRC).toContain('FLEET_ENV=\\$(bash infra/scripts/fleet-profile-env.sh)');
  const script = join(REPO, 'infra', 'scripts', 'fleet-profile-env.sh');
  const env = { ...process.env } as Record<string, string>;
  for (const k of Object.keys(env)) if (k.startsWith('PT_')) delete env[k];
  const on = Bun.spawnSync(['bash', script], { env }).stdout.toString();
  for (const kv of ['PT_CH_PRIVDROP=1', 'PT_CH_UID=platinum-vmm', 'PT_VM_DISK_IOPS=10000', 'PT_BUILD_ROOTLESS=1',
    'PT_GUEST_CMDLINE_EXTRA="8250.nr_uarts=1 initcall_blacklist=jent_mod_init"']) {
    expect(on.split('\n')).toContain(kv);
  }
  // The installer env wins, an explicit 0 included; PT_FLEET_PROFILE=0 writes nothing.
  const over = Bun.spawnSync(['bash', script], { env: { ...env, PT_GUEST_RAM_THP: '0' } }).stdout.toString();
  expect(over.split('\n')).toContain('PT_GUEST_RAM_THP=0');
  expect(Bun.spawnSync(['bash', script], { env: { ...env, PT_FLEET_PROFILE: '0' } }).stdout.toString()).toBe('');
});
