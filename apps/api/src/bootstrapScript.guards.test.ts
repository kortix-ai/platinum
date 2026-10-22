// Source + behaviour guards for infra/01-bootstrap.sh, the script every host and
// control-plane box is built with. Both regressions below were hit bringing up
// the isolated bench lane on 2026-10-14.
//
// 1. HOME. A transient systemd unit (systemd-run) and cloud-init both run the
//    installer with HOME unset; the Bun installer dereferences $HOME under
//    `set -u`, so all three attempts died with "HOME: unbound variable" and the
//    whole host install aborted at stage 2.
// 2. Hugepages on a control-plane box. The 8 GB reservation backs microVM guest
//    RAM; a PT_HOST_ROLE=cp box runs no VMs, and the bench CP (8 GB total) came
//    up with 6 GB pinned in hugetlb and 1.3 GB left for the CP and Postgres.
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

test('the hugepage reservation is never written on a PT_HOST_ROLE=cp box', () => {
  const write = lineOf(/vm\.nr_hugepages = 4096/);
  expect(write).toBeGreaterThan(-1);
  // Walk upward from the write to the nearest enclosing `if`; it must be the cp guard,
  // and the write must sit in its else-branch.
  let depth = 0, guard = -1, elseLine = -1;
  for (let i = write - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t === 'fi') depth++;
    else if (t === 'else' && depth === 0 && elseLine === -1) elseLine = i;
    else if (/^if /.test(t)) { if (depth === 0) { guard = i; break; } depth--; }
  }
  expect(guard).toBeGreaterThan(-1);
  expect(lines[guard]).toMatch(/if \[ "\$HOST_ROLE" = "cp" \]; then/);
  expect(elseLine).toBeGreaterThan(guard);
});
