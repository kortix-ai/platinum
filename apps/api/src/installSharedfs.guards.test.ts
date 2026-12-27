// Source-level guard: a host installed with GET /install.sh (inline in server.ts) can
// serve Drives. It needs three things that used to come only from a deploy-hosts.sh roll:
// the client in the image, the client on the host, and the metadata address in host.env.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const DOCKERFILE = readFileSync(join(import.meta.dir, '..', 'Dockerfile'), 'utf8');

test('the control-plane image carries pt-sharedfs, and the install bundle takes it from there', () => {
  expect(DOCKERFILE).toMatch(/cd hosts\/sharedfs && go build [^\n]*-o \/out\/pt-sharedfs \.\/cmd\/sharedfs/);
  expect(DOCKERFILE).toMatch(/COPY --from=agents [^\n]*\/out\/pt-sharedfs[^\n]* \/app\/dist\//);
  expect(SRC).toMatch(/for \(const extra of \[[^\]]*'pt-sharedfs'[^\]]*\]\)/);
});

test('install.sh renames pt-sharedfs into place: the running agent hashes that file', () => {
  const staged = SRC.indexOf('/usr/local/bin/.pt-sharedfs.new\n');
  const moved = SRC.indexOf('mv -f /usr/local/bin/.pt-sharedfs.new /usr/local/bin/pt-sharedfs');
  expect(staged).toBeGreaterThan(-1);
  expect(moved).toBeGreaterThan(staged);
});

test('host.env names the metadata service only when the control plane has one', () => {
  const start = SRC.indexOf('cat > /etc/platinum/host.env <<EOF');
  const end = SRC.indexOf('.filter(([_, v]) => v)', start);
  expect(start).toBeGreaterThan(-1);
  expect(SRC.slice(start, end)).toContain("['PT_SHAREDFS_METAD', process.env.PT_SHAREDFS_METAD?.trim()]");
});
