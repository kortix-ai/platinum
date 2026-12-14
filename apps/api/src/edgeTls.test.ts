import { expect, test } from 'bun:test';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSelfSignedCert, certPem } from '../../edge/src/csr';
import { CP_TLS_NAME } from '../../edge/src/cpTls';
import { edgeLeg, parseEdgeTlsPin, validateEdgeTlsCert, _resetEdgeLegCounts, edgeLegDiagnostics, edgeLegMetricLines } from './edgeTls';

// What a host may publish as its control-plane TLS certificate (POST /internal/hosts/self/edge-tls)
// and how a leg is chosen from it (edgeTls.ts). The CP pins what it stores as the only trust anchor
// for that host, so it takes nothing but the edge's own kind of certificate.

const DAY = 86400_000;
const now = Date.now();
function make(opts: { name?: string; from?: number; to?: number; signer?: 'self' | 'other' } = {}) {
  const k = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = buildSelfSignedCert(opts.name ?? CP_TLS_NAME, opts.signer === 'other' ? other.privateKey : k.privateKey, k.publicKey,
    { notBefore: opts.from ?? now - 60_000, notAfter: opts.to ?? now + 400 * DAY, serial: randomBytes(16) });
  return certPem(der);
}
function openssl(args: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'pt-edgetls-'));
  const p = Bun.spawnSync(['openssl', 'req', '-x509', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '30', '-subj', '/CN=x', ...args]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return readFileSync(join(dir, 'c.pem'), 'utf8');
}

test('the edge\'s own certificate is accepted and stored re-serialized, with its key hash and expiry', () => {
  const pem = make();
  const v = validateEdgeTlsCert({ cert: pem, port: 18443 }, 80, now);
  expect(v.ok).toBe(true);
  if (!v.ok) return;
  expect(v.record.port).toBe(18443);
  expect(v.record.cert.trim()).toBe(pem.trim());
  expect(v.record.spki).toMatch(/^[0-9a-f]{64}$/);
  expect(Date.parse(v.record.notAfter)).toBeGreaterThan(now + 399 * DAY);
  expect(parseEdgeTlsPin(v.record)).toEqual({ port: 18443, cert: v.record.cert });
});

test('anything else is refused: name, key, CA, signer, validity, extra PEM blocks, ports', () => {
  const pem = make();
  const refuse = (body: unknown, why: RegExp) => {
    const v = validateEdgeTlsCert(body, 80, now);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toMatch(why);
  };
  refuse({ cert: make({ name: 'edge.example.com' }), port: 18443 }, /must name exactly/);
  refuse({ cert: make({ signer: 'other' }), port: 18443 }, /self-signed/);
  refuse({ cert: make({ to: now + 3600_000 }), port: 18443 }, /expires within a day/);
  refuse({ cert: make({ from: now + 2 * DAY }), port: 18443 }, /not valid yet/);
  refuse({ cert: make({ to: now + 900 * DAY }), port: 18443 }, /more than 825 days/);
  refuse({ cert: openssl(['-newkey', 'rsa:2048', '-addext', `subjectAltName=DNS:${CP_TLS_NAME}`, '-addext', 'basicConstraints=critical,CA:TRUE']), port: 18443 }, /EC P-256/);
  refuse({ cert: openssl(['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-addext', `subjectAltName=DNS:${CP_TLS_NAME}`, '-addext', 'basicConstraints=critical,CA:FALSE']), port: 18443 }, /its own CA/);
  refuse({ cert: pem + pem, port: 18443 }, /exactly one PEM/);
  refuse({ cert: pem + '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n', port: 18443 }, /exactly one PEM/);
  refuse({ cert: 'x'.repeat(5000), port: 18443 }, /at most/);
  for (const port of [22, 80, 18048, 0, 70000, 1.5, '18443']) refuse({ cert: pem, port }, /port/);
  // The CP's own edge port (PT_EDGE_PORT) too.
  expect(validateEdgeTlsCert({ cert: pem, port: 8081 }, 8081, now).ok).toBe(false);
  refuse(null, /port/);
});

test('a stored record is read only when it is one: anything odd is no certificate', () => {
  const cert = make();
  expect(parseEdgeTlsPin({ port: 18443, cert })).toEqual({ port: 18443, cert });
  for (const bad of [null, 'x', { port: '18443', cert }, { port: 18443 }, { port: 18443, cert: 'not pem' }, { port: 0, cert },
    { port: 18443, cert: cert + 'x'.repeat(5000) }, { port: 18443, cert: cert + cert }]) {
    expect(parseEdgeTlsPin(bad)).toBeNull();
  }
});

test('the leg: off is always clear; a published host is always TLS; the rest by mode, counted', () => {
  _resetEdgeLegCounts();
  const pin = { port: 18443, cert: make() };
  const pinned = { publicIp: '192.0.2.1', edgeTls: pin }, bare = { publicIp: '192.0.2.2', edgeTls: null };
  expect(edgeLeg(pinned, 80, 'off')).toEqual({ scheme: 'plain', port: 80 });
  expect(edgeLeg(bare, 80, 'off')).toEqual({ scheme: 'plain', port: 80 });
  for (const mode of ['prefer', 'require'] as const) {
    expect(edgeLeg(pinned, 80, mode)).toEqual({ scheme: 'tls', port: 18443, tls: { ca: pin.cert, serverName: CP_TLS_NAME } });
  }
  expect(edgeLeg(bare, 80, 'prefer')).toEqual({ scheme: 'plain', port: 80 });
  expect(edgeLeg(bare, 80, 'require')).toEqual({ scheme: 'refused', reason: 'edge-tls-unavailable' });
  expect(edgeLegDiagnostics()).toMatchObject({ plainOff: 2, tls: 2, plainNoCert: 1, refusedNoCert: 1 });
  const lines = edgeLegMetricLines().join('\n');
  expect(lines).toContain('platinum_edge_leg_total{scheme="plain",reason="no_certificate"} 1');
  expect(lines).toContain('platinum_edge_leg_total{scheme="tls",reason="pinned"} 2');
  expect(lines).toContain('platinum_edge_tls_mode{mode="off"} 1');
});
