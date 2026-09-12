// Test fixtures for orgSecrets/sealing.test.ts — DISPOSABLE, minted at test time.
//
// These four certs/keys are generated on import by shelling out to `openssl`
// with the SAME flags infra/scripts/setup-vsock-rpc.sh uses on a real host
// (`req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256`, CA:TRUE, IP SANs,
// -days 825), into a mode-0700 temp dir that is deleted before this module
// finishes loading. Nothing is written inside the repo and no private key
// material is committed.
//
// This file used to embed the four PEMs inline, on the reasoning that a
// hermetic suite should not depend on a system binary's flags. That trade is
// not worth it: embedding puts four PEM private-key blocks in
// git forever, which the blocking secret scan flags and which no allowlist
// entry actually makes safer. Generating instead is also a fidelity *gain* —
// the fixtures are now produced by the exact command that provisions a host,
// so a flag change there surfaces here. openssl is present on macOS, on the CI
// runner, and on the hosts; if it is ever missing, generation throws (see
// below) and the suite fails loudly rather than skipping the tests that prove
// the loopback-anchor hardening.
//
//   hostA    CA:TRUE,  SAN IP:10.0.0.1, IP:127.0.0.1   — the legitimate anchor
//   hostB    CA:TRUE,  SAN IP:10.0.0.2, IP:127.0.0.1   — another host in the fleet
//   loopOnly CA:TRUE,  SAN IP:127.0.0.1                — the loopback-only anchor
//                                                        that would otherwise match
//                                                        EVERY host
//   notCa    CA:FALSE, SAN IP:10.0.0.1, IP:127.0.0.1   — not a pinned anchor shape

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Shape = { name: string; ca: boolean; san: string };

const SHAPES: readonly Shape[] = [
  { name: 'hostA', ca: true, san: 'IP:10.0.0.1,IP:127.0.0.1' },
  { name: 'hostB', ca: true, san: 'IP:10.0.0.2,IP:127.0.0.1' },
  { name: 'loopOnly', ca: true, san: 'IP:127.0.0.1' },
  { name: 'notCa', ca: false, san: 'IP:10.0.0.1,IP:127.0.0.1' },
];

/**
 * Mint every fixture in one pass. Called exactly once — the module-level
 * `const`s below hold the result for the whole suite run, so a file that
 * imports several fixtures still pays for a single generation.
 */
function mintFixtures(): Record<string, { cert: string; key: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'pt-sealing-fixtures-'));
  try {
    const out: Record<string, { cert: string; key: string }> = {};
    for (const { name, ca, san } of SHAPES) {
      const certPath = join(dir, `${name}.crt`);
      const keyPath = join(dir, `${name}.key`);
      try {
        execFileSync(
          'openssl',
          [
            'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
            '-keyout', keyPath,
            '-out', certPath,
            '-subj', `/CN=${name}`,
            '-addext', `basicConstraints=critical,CA:${ca ? 'TRUE' : 'FALSE'}`,
            '-addext', `subjectAltName=${san}`,
            '-days', '825',
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const stderr = (err as { stderr?: Buffer | string } | null)?.stderr?.toString().trim();
        throw new Error(
          `sealing test fixtures: could not generate the "${name}" cert with openssl.\n` +
          'These tests prove the host sealing-identity hardening (notably that a loopback-only\n' +
          'anchor is refused) and must not be skipped. Install openssl and re-run.\n' +
          `openssl: ${detail}${stderr ? `\nstderr: ${stderr}` : ''}`,
          { cause: err },
        );
      }
      out[name] = { cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') };
    }
    return out;
  } finally {
    // The private keys exist on disk only for the few ms between openssl
    // writing them and the read above.
    rmSync(dir, { recursive: true, force: true });
  }
}

const FIXTURES = mintFixtures();

export const hostA_CERT = FIXTURES.hostA!.cert;
export const hostA_KEY = FIXTURES.hostA!.key;

export const hostB_CERT = FIXTURES.hostB!.cert;
export const hostB_KEY = FIXTURES.hostB!.key;

export const loopOnly_CERT = FIXTURES.loopOnly!.cert;
export const loopOnly_KEY = FIXTURES.loopOnly!.key;

export const notCa_CERT = FIXTURES.notCa!.cert;
export const notCa_KEY = FIXTURES.notCa!.key;
