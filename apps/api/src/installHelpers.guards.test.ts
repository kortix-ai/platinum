// Source-level guards (same style as installGate.guards.test.ts: server.ts boots
// the whole control plane on import). A host installed from /install.sh must get
// what a deploy-hosts.sh roll gives it: without pt-volfs it reports no volume
// support, and without the slices its VMs run with no memory or CPU limits.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const REPO = join(import.meta.dir, '..', '..', '..');

test('the /install bundle carries pt-volfs and pt-ka when the CP has them', () => {
  expect(SRC).toContain("for (const extra of ['pt-volfs', 'pt-ka'])");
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

test('host-install.sh builds pt-volfs and pt-ka from source', () => {
  const sh = readFileSync(join(REPO, 'infra', 'scripts', 'host-install.sh'), 'utf8');
  expect(sh).toContain('libext2fs-dev');
  expect(sh).toContain('make -s -C hosts/host-agent/cmd/pt-volfs');
  expect(sh).toContain('(cd hosts/pt-ka && CGO_ENABLED=0 go build -o /var/platinum/data/builds/pt-ka .)');
});
