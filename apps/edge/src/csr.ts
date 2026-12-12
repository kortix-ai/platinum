// A KEY AND A CERTIFICATE SIGNING REQUEST, MADE ON THE HOST (directCert.ts).
//
// The direct listener's certificate (directRouting.ts) is issued by the control plane through ACME
// DNS-01, but its key is made here and never leaves this host: the CP is sent a PKCS#10 request
// (RFC 2986) naming one DNS name, signed with the key, and answers the certificate. node:crypto
// makes the P-256 key and the ECDSA signature; it does not build a request, so this does, in DER,
// with the one extension ACME needs (subjectAltName, RFC 5280 4.2.1.6). `openssl req -verify`
// accepts what it makes (csr.test.ts).

import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

const len = (n: number): number[] => {
  if (n < 0x80) return [n];
  const out: number[] = [];
  for (let v = n; v > 0; v >>= 8) out.unshift(v & 0xff);
  return [0x80 | out.length, ...out];
};
const tlv = (tag: number, body: Uint8Array | number[]): Uint8Array => {
  const b = body instanceof Uint8Array ? body : Uint8Array.from(body);
  return Uint8Array.from([tag, ...len(b.length), ...b]);
};
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const seq = (...parts: Uint8Array[]) => tlv(0x30, cat(...parts));
const set = (...parts: Uint8Array[]) => tlv(0x31, cat(...parts));
const OID = {
  commonName: [0x55, 0x04, 0x03],
  ecdsaWithSha256: [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02],
  extensionRequest: [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x0e],
  subjectAltName: [0x55, 0x1d, 0x11],
};
const oid = (o: number[]) => tlv(0x06, o);

/** A DNS name a CSR may carry: lower case, labels of [a-z0-9-], a `*.` first label allowed. */
export function isCsrName(name: string): boolean {
  return name.length <= 253 && /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
}

/** The DER CSR for `name`, signed with `key` (an EC P-256 private key). */
export function buildCsr(name: string, key: KeyObject, publicKey: KeyObject): Uint8Array {
  if (!isCsrName(name)) throw new Error(`not a DNS name for a certificate: ${JSON.stringify(name)}`);
  const ascii = new TextEncoder().encode(name);
  const subject = seq(set(seq(oid(OID.commonName), tlv(0x0c, ascii))));
  const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
  const san = seq(tlv(0x82, ascii)); // GeneralNames { dNSName }
  const extensions = seq(seq(oid(OID.subjectAltName), tlv(0x04, san)));
  const attributes = tlv(0xa0, seq(oid(OID.extensionRequest), set(extensions)));
  const info = seq(tlv(0x02, [0]), subject, spki, attributes);
  const signature = new Uint8Array(sign('sha256', info, { key, dsaEncoding: 'der' }));
  return seq(info, seq(oid(OID.ecdsaWithSha256)), tlv(0x03, cat(Uint8Array.from([0]), signature)));
}

// UTCTime (RFC 5280 4.1.2.5.1: YYMMDDHHMMSSZ) for 1950-2049; GeneralizedTime after.
const time = (ms: number): Uint8Array => {
  const iso = new Date(Math.floor(ms / 1000) * 1000).toISOString(); // 2026-12-11T10:00:00.000Z
  const digits = iso.slice(0, 19).replace(/[-T:]/g, '');           // 20261211100000
  const year = Number(digits.slice(0, 4));
  return year < 2050 ? tlv(0x17, new TextEncoder().encode(digits.slice(2) + 'Z'))
    : tlv(0x18, new TextEncoder().encode(digits + 'Z'));
};
const EXT = {
  basicConstraints: [0x55, 0x1d, 0x13],
  keyUsage: [0x55, 0x1d, 0x0f],
};
const critical = tlv(0x01, [0xff]);

/**
 * A self-signed X.509 v3 certificate (DER) for `name`, for `key` (EC P-256): the host edge's
 * control-plane TLS listener (cpTls.ts). The control plane pins it as the only trust anchor for
 * that host, so it is its own CA (basicConstraints CA:TRUE, critical: Bun's TLS client refuses a
 * self-signed CA:FALSE anchor in fetch, setup-vsock-rpc.sh), with keyUsage digitalSignature and
 * keyCertSign and one subjectAltName dNSName.
 */
export function buildSelfSignedCert(name: string, key: KeyObject, publicKey: KeyObject, opts: { notBefore: number; notAfter: number; serial: Uint8Array }): Uint8Array {
  if (!isCsrName(name) || name.startsWith('*.')) throw new Error(`not a DNS name for a certificate: ${JSON.stringify(name)}`);
  const ascii = new TextEncoder().encode(name);
  const dn = seq(set(seq(oid(OID.commonName), tlv(0x0c, ascii))));
  const spki = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }));
  // A positive INTEGER: the top bit clear, and no leading zero byte.
  const serial = Uint8Array.from(opts.serial.slice(0, 16));
  serial[0] = (serial[0]! & 0x7f) || 0x01;
  const alg = seq(oid(OID.ecdsaWithSha256));
  const extensions = seq(
    seq(oid(EXT.basicConstraints), critical, tlv(0x04, seq(tlv(0x01, [0xff])))),
    // digitalSignature (bit 0) and keyCertSign (bit 5): 10000100, 2 unused bits.
    seq(oid(EXT.keyUsage), critical, tlv(0x04, tlv(0x03, [0x02, 0x84]))),
    seq(oid(OID.subjectAltName), tlv(0x04, seq(tlv(0x82, ascii)))),
  );
  const tbs = seq(
    tlv(0xa0, tlv(0x02, [2])),            // version v3
    tlv(0x02, serial),
    alg,
    dn,                                   // issuer: itself
    seq(time(opts.notBefore), time(opts.notAfter)),
    dn,
    spki,
    tlv(0xa3, extensions),
  );
  const signature = new Uint8Array(sign('sha256', tbs, { key, dsaEncoding: 'der' }));
  return seq(tbs, alg, tlv(0x03, cat(Uint8Array.from([0]), signature)));
}

/** PEM of a DER certificate. */
export const certPem = (der: Uint8Array): string =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;

export type HostKey = { privatePem: string; csrDer: Uint8Array; spkiSha256: string };

/** A new P-256 key and its CSR for `name`. The private key comes back as PKCS#8 PEM, for a 0600 file. */
export function newHostKey(name: string): HostKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    csrDer: buildCsr(name, privateKey, publicKey),
    spkiSha256: spkiSha256(publicKey),
  };
}

/** The SHA-256 of a public key's SPKI DER, hex: what ties a certificate to the key it was asked for. */
export function spkiSha256(publicKey: KeyObject): string {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

export const toB64u = (u: Uint8Array): string => Buffer.from(u).toString('base64url');
