// How a recording is sealed at rest (recordings.ts): pure, no database, no network.
//
// Each recording has a data key of its own (32 random bytes), kept only sealed by the secrets
// keyring (secrets.ts encryptWithAad) under an AAD naming the org, the browser and the recording.
// Each chunk of its MP4 is one object: its bytes in SEGMENT_BYTES segments, each sealed with
// AES-256-GCM under that key, a nonce of the chunk's own random 8 bytes and the segment's index,
// and an AAD naming the recording, the chunk and the segment, and saying whether it is the last.
// A segment cannot be moved to another place, chunk or recording, nor a chunk cut short at a
// segment boundary, without failing to open. Erasing the sealed key erases the video wherever a
// copy of an object survives.
//
// Fixed-size segments make a byte range of the MP4 a range of objects: a player's seek reads and
// opens only the segments it needs (rangeOf).

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { decryptWithAad, encryptWithAad, type EncryptedSecretV2 } from '../secrets';

export const SEGMENT_BYTES = 64 * 1024;
const TAG_BYTES = 16;

export const recordingAad = (orgId: string, browserId: string, recordingId: string) =>
  Buffer.from(`pt-browser-recording/v1:${orgId}:${browserId}:${recordingId}`);

export const newDataKey = (): Buffer => randomBytes(32);
export const sealDataKey = (key: Buffer, aad: Buffer): EncryptedSecretV2 => encryptWithAad(key.toString('base64'), aad);
export function openDataKey(enc: { n: string; c: string }, aad: Buffer): Buffer {
  const k = Buffer.from(decryptWithAad(enc, aad), 'base64');
  if (k.length !== 32) throw new Error('a recording key is not 32 bytes');
  return k;
}

/** The sealed size of a chunk of `bytes`. */
export const sealedSize = (bytes: number) => bytes + TAG_BYTES * Math.ceil(bytes / SEGMENT_BYTES);

function segmentAad(aad: Buffer, seq: number, index: number, last: boolean): Buffer {
  const b = Buffer.alloc(9);
  b.writeUInt32BE(seq, 0); b.writeUInt32BE(index, 4); b[8] = last ? 1 : 0;
  return Buffer.concat([aad, b]);
}
function segmentNonce(nonce: Buffer, index: number): Buffer {
  const n = Buffer.alloc(12);
  nonce.copy(n, 0, 0, 8); n.writeUInt32BE(index, 8);
  return n;
}

/** A chunk sealed: the object's bytes and the nonce (base64) its row keeps. */
export function sealChunk(key: Buffer, aad: Buffer, seq: number, plain: Uint8Array): { sealed: Buffer; nonce: string } {
  if (!plain.length) throw new Error('an empty chunk is not stored');
  const nonce = randomBytes(8);
  const count = Math.ceil(plain.length / SEGMENT_BYTES);
  const out: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const c = createCipheriv('aes-256-gcm', key, segmentNonce(nonce, i));
    c.setAAD(segmentAad(aad, seq, i, i === count - 1));
    out.push(c.update(plain.subarray(i * SEGMENT_BYTES, Math.min(plain.length, (i + 1) * SEGMENT_BYTES))), c.final(), c.getAuthTag());
  }
  return { sealed: Buffer.concat(out), nonce: nonce.toString('base64') };
}

/** Which object bytes hold MP4 bytes [from, to) of a chunk of `bytes`, and where they start. */
export function rangeOf(bytes: number, from: number, to: number): { start: number; end: number; first: number; last: number } {
  if (!(from >= 0 && to <= bytes && from < to)) throw new Error('range outside the chunk');
  const first = Math.floor(from / SEGMENT_BYTES), last = Math.floor((to - 1) / SEGMENT_BYTES);
  const seg = SEGMENT_BYTES + TAG_BYTES;
  const lastLen = Math.min(SEGMENT_BYTES, bytes - last * SEGMENT_BYTES);
  return { start: first * seg, end: last * seg + lastLen + TAG_BYTES, first, last };
}

/**
 * Opens segments [first, last] of a chunk of `bytes` (the object bytes rangeOf named) and returns
 * MP4 bytes [from, to). Throws when any segment does not open: a wrong key, place or truncation.
 */
export function openRange(key: Buffer, aad: Buffer, seq: number, nonce: string, bytes: number, objectBytes: Uint8Array, from: number, to: number): Buffer {
  const { first, last } = rangeOf(bytes, from, to);
  const n = Buffer.from(nonce, 'base64');
  if (n.length !== 8) throw new Error('a chunk nonce is not 8 bytes');
  const count = Math.ceil(bytes / SEGMENT_BYTES);
  const out: Buffer[] = [];
  let off = 0;
  for (let i = first; i <= last; i++) {
    const len = Math.min(SEGMENT_BYTES, bytes - i * SEGMENT_BYTES);
    const ct = objectBytes.subarray(off, off + len), tag = objectBytes.subarray(off + len, off + len + TAG_BYTES);
    if (tag.length !== TAG_BYTES) throw new Error('a sealed segment is cut short');
    const d = createDecipheriv('aes-256-gcm', key, segmentNonce(n, i));
    d.setAAD(segmentAad(aad, seq, i, i === count - 1));
    d.setAuthTag(tag);
    out.push(d.update(ct), d.final());
    off += len + TAG_BYTES;
  }
  const plain = Buffer.concat(out);
  const base = first * SEGMENT_BYTES;
  return plain.subarray(from - base, to - base);
}
