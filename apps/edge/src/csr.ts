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
