// A throwaway certificate authority for tests (openssl): signs a CSR into a leaf with the CSR's
// subjectAltName, as an ACME CA would. Test-only; never imported by a server.
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function makeTestCa() {
  const dir = mkdtempSync(join(tmpdir(), 'pt-test-ca-'));
  const run = (args: string[]) => {
    const p = Bun.spawnSync(['openssl', ...args]);
    if (p.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${p.stderr.toString()}`);
  };
  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', join(dir, 'ca.key'),
    '-out', join(dir, 'ca.crt'), '-days', '2', '-subj', '/CN=pt test ca']);
  let n = 0;
  /** A leaf for the DER CSR, valid `days`. */
  function sign(csrDer: Uint8Array, days = 90): string {
    const i = ++n;
    const csr = join(dir, `${i}.csr`), crt = join(dir, `${i}.crt`);
    writeFileSync(csr, `-----BEGIN CERTIFICATE REQUEST-----\n${Buffer.from(csrDer).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE REQUEST-----\n`);
    run(['x509', '-req', '-in', csr, '-CA', join(dir, 'ca.crt'), '-CAkey', join(dir, 'ca.key'), '-set_serial', String(1000 + i),
      '-days', String(days), '-copy_extensions', 'copy', '-out', crt]);
    return readFileSync(crt, 'utf8') + readFileSync(join(dir, 'ca.crt'), 'utf8');
  }
  return { dir, sign };
}

/** The DER of the first certificate in a PEM chain. */
export const csrPem = (der: Uint8Array) => `-----BEGIN CERTIFICATE REQUEST-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE REQUEST-----\n`;
