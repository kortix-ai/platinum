// Source + behaviour guards for infra/01-bootstrap.sh, the script every host and
// control-plane box is built with. Both regressions below were hit bringing up
// the isolated bench lane on 2026-10-14.
//
// 1. HOME. A transient systemd unit (systemd-run) and cloud-init both run the
//    installer with HOME unset; the Bun installer dereferences $HOME under
//    `set -u`, so all three attempts died with "HOME: unbound variable" and the
//    whole host install aborted at stage 2.
// 2. Hugepages. The script used to reserve an 8 GB hugetlb pool "for guest RAM";
//    guest RAM is a shared memfd with THP, so the pool backed nothing (bench CP: 6 GB
//    pinned, 1.3 GB left; every prod host: 8 GiB at Free == Total, 2026-10-17).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PATH = join(import.meta.dir, '..', '..', '..', 'infra', '01-bootstrap.sh');
const SRC = readFileSync(PATH, 'utf8');
const lines = SRC.split('\n');
const lineOf = (re: RegExp) => lines.findIndex((l) => re.test(l) && !l.trimStart().startsWith('#'));

// The Bun install is now scripts/install-host-bun.sh (pinned + checksum-verified,
// see the test below) and still writes "$HOME/.bun/bin/bun", so HOME must
// still be defaulted first; this used to anchor on the `bun.sh/install | bash` line.
test('HOME is defaulted before anything that needs it (the Bun installer)', () => {
  const home = lineOf(/^export HOME="\$\{HOME:-/);
  const bun = lineOf(/install-host-bun\.sh/);
  const bunHome = lineOf(/"\$HOME\/\.bun\/bin\/bun"/);
  expect(home).toBeGreaterThan(-1);
  expect(bun).toBeGreaterThan(-1);
  expect(home).toBeLessThan(bun);
  expect(home).toBeLessThan(bunHome);
});

// M6 (supply chain): `curl https://bun.sh/install | bash` ran an unverified
// script as root on every new host and CP and installed whatever Bun was newest
// (1.4.4 on 2026-10-22, against the fleet's pinned 1.4.2). Nothing fetched from
// the network may be piped straight into a shell here.
test('no download is piped into a shell; Bun comes from the pinned installer', () => {
  const piped = lines.filter((l) => !l.trimStart().startsWith('#')
    && /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z)?sh\b/.test(l));
  expect(piped).toEqual([]);
  expect(SRC).toContain('scripts/install-host-bun.sh');
});

test('the HOME default really yields a home directory when HOME is unset (set -u)', () => {
  const exports = lines.filter((l) => /^export HOME="\$\{HOME:-/.test(l)).join('\n');
  const r = Bun.spawnSync(['env', '-u', 'HOME', 'bash', '-euc', `${exports}\nprintf %s "$HOME"`]);
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toMatch(/^\/\S+/);
});

test('no hugepage pool is reserved: guest RAM is a memfd with THP, never hugetlbfs', () => {
  // Every prod host carried a 4096-page (8 GiB) pool at Free == Total, Rsvd 0 (2026-10-17):
  // nothing backs guest RAM with hugetlbfs, so the pool only took memory from the host.
  expect(lineOf(/vm\.nr_hugepages\s*=\s*[1-9]/)).toBe(-1);
  const agent = readFileSync(join(import.meta.dir, '..', '..', '..', 'hosts', 'host-agent', 'cmd', 'host-agent', 'main.go'), 'utf8');
  const mem = agent.split('\n').find((l) => l.includes('"--memory"'));
  expect(mem).toBeDefined();
  // If guest RAM ever moves to hugetlbfs, this reservation has to come back with it.
  expect(mem).not.toMatch(/hugepages=on/);
  expect(mem).toMatch(/shared=on/);
});

test('an old reservation is removed and released only when no page is in use', () => {
  const rm = lineOf(/rm -f \/etc\/sysctl\.d\/99-platinum-hugepages\.conf/);
  const release = lineOf(/echo 0 > \/proc\/sys\/vm\/nr_hugepages/);
  expect(rm).toBeGreaterThan(-1);
  expect(release).toBeGreaterThan(rm);
  const guard = lines.slice(rm, release).join('\n');
  expect(guard).toMatch(/HugePages_Free/);
  expect(guard).toMatch(/HugePages_Rsvd/);
});
