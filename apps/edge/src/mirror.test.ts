import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

// apps/edge and apps/api each keep their own copy of a couple of files that
// MUST behave identically on both sides of the wire (the backpressured raw-
// socket writer, the Bun runtime floor guard). There is no shared package
// (see the split PR's design notes: the install tarball at
// apps/api/src/server.ts only ships `./apps/edge/{package.json,bun.lock,
// tsconfig.json,src}` — no workspace link back to apps/api — so a real
// `packages/transport` would need tar-list, rsync and tsconfig `paths`
// changes for two ~40-line files). Instead: keep them byte-identical and
// prove it here.
//
// This test only runs in CI's `edge` lane, which checks out the FULL repo
// (`actions/checkout@v4`, no sparse/path filter — see .github/workflows/
// tests.yml), so the relative read of `../../api/src/*` resolves. It is not
// part of what ships to a sandbox host: the host install tarball (built by
// apps/api/src/server.ts) lists `./apps/edge/src` verbatim (this file goes
// along for the ride, inert) but never `./apps/api/src`, and the host install
// script (infra/scripts/host-install.sh) only runs `bun install --production`
// there — it never runs `bun test` — so a missing `../../api/src` on a host
// is never reached.
const MIRRORED_FILES = ['socketWrite.ts', 'bunRuntime.ts'];

for (const name of MIRRORED_FILES) {
  test(`apps/edge/src/${name} is byte-identical to apps/api/src/${name}`, () => {
    const edge = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
    const api = readFileSync(new URL(`../../api/src/${name}`, import.meta.url), 'utf8');
    expect(edge).toBe(api);
  });
}
