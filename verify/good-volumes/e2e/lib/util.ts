// Shared helpers: volume snapshots through the gateway, deterministic content,
// guest-side file operations, the upload protocol, and read-only S3 access.
import { createHash } from 'node:crypto';
import { S3Client } from 'bun';
import type { Api } from './api';
import { q, type Sandbox } from './harness';
import type { Rig } from './rig';

export const MiB = 1 << 20;

/** Every regular file of a volume at a ref, as {"/path": text}. */
export async function snapshot(api: Api, v: string, at?: string): Promise<Record<string, string>> {
  const entries = await api.lsAll(v, '/', at);
  const out: Record<string, string> = {};
  for (const e of entries.filter((x) => x.type === 'file').sort((a, b) => (a.path < b.path ? -1 : 1))) {
    out[e.path] = await api.readText(v, e.path, at);
  }
  return out;
}

/** Paths (relative, no leading slash) and contents of every file under dir in a guest. */
export async function guestTree(sbx: Sandbox, dir: string): Promise<Record<string, string>> {
  const r = await sbx.sh(`cd ${q(dir)} && find . -type f | sort | while read -r f; do printf '%s\\t' "\${f#./}"; base64 -w0 < "$f"; echo; done`);
  const out: Record<string, string> = {};
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const i = line.indexOf('\t');
    out['/' + line.slice(0, i)] = Buffer.from(line.slice(i + 1), 'base64').toString('utf8');
  }
  return out;
}

export function guestWrite(sbx: Sandbox, path: string, content: string) {
  return sbx.sh(`mkdir -p "$(dirname ${q(path)})" && printf '%s' ${q(content)} > ${q(path)}`);
}

export const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** Deterministic pseudo-random bytes (xorshift), so re-uploads dedupe exactly. */
export function bytes(seed: number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

export function chunks(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let off = 0; off < data.length; off += MiB) out.push(data.subarray(off, Math.min(off + MiB, data.length)));
  return out;
}

export type UploadFile = { path: string; data: Uint8Array; mode?: number };

/** The full upload protocol (4.3): plan, PUT only the missing blocks, commit. */
export async function upload(api: Api, v: string, files: UploadFile[], o: { overwrite?: boolean; dirs?: string[]; parallel?: number } = {}) {
  const byShaData = new Map<string, Uint8Array>();
  const plan = files.map((f) => {
    const blocks = chunks(f.data).map((c) => { const s = sha256(c); byShaData.set(s, c); return s; });
    return { path: f.path, size: f.data.length, mode: f.mode ?? 0o644, mtime: Date.now(), blocks };
  });
  const p = await api.uploadPlan(v, { overwrite: o.overwrite ?? false, files: plan, dirs: o.dirs ?? [] });
  const missing = [...p.missing];
  const par = o.parallel ?? 16;
  await Promise.all(Array.from({ length: par }, async () => {
    for (let s = missing.pop(); s; s = missing.pop()) await api.uploadBlock(v, p.upload_id, s, byShaData.get(s)!);
  }));
  const res = await api.uploadCommit(v, p.upload_id);
  return { ...res, missing: p.missing.length, uploadId: p.upload_id };
}

/**
 * The upload protocol for a file too big to hold in memory: block i is
 * bytes(seed + i, 1 MiB), generated when it is hashed and again when it is
 * sent, so any size costs a few MiB of driver memory.
 */
export async function uploadGenerated(api: Api, v: string, path: string, seed: number, blocks: number, o: { parallel?: number } = {}) {
  const block = (i: number) => bytes(seed + i, MiB);
  const shas: string[] = [];
  const index = new Map<string, number>();
  for (let i = 0; i < blocks; i++) { const s = sha256(block(i)); shas.push(s); if (!index.has(s)) index.set(s, i); }
  const p = await api.uploadPlan(v, { overwrite: false, files: [{ path, size: blocks * MiB, mode: 0o644, mtime: Date.now(), blocks: shas }], dirs: [] });
  const missing = [...p.missing];
  await Promise.all(Array.from({ length: o.parallel ?? 16 }, async () => {
    for (let s = missing.pop(); s; s = missing.pop()) await api.uploadBlock(v, p.upload_id, s, block(index.get(s)!));
  }));
  const res = await api.uploadCommit(v, p.upload_id);
  return { ...res, missing: p.missing.length, uploadId: p.upload_id, lastBlock: block(blocks - 1) };
}

export function s3(rig: Rig) {
  const ep = rig.s3.endpoint;
  return new S3Client({
    endpoint: ep.startsWith('http') ? ep : `https://${ep}`, region: rig.s3.region, bucket: rig.s3.bucket,
    accessKeyId: rig.s3.accessKey, secretAccessKey: rig.s3.secretKey,
  });
}

/** All keys under a prefix (paginated). Read-only. */
export async function listKeys(rig: Rig, prefix: string): Promise<{ key: string; size: number; lastModified?: string }[]> {
  const c = s3(rig); const out: { key: string; size: number; lastModified?: string }[] = [];
  let token: string | undefined;
  do {
    const r: any = await c.list({ prefix, maxKeys: 1000, continuationToken: token } as any);
    for (const o of r.contents ?? []) out.push({ key: o.key, size: o.size, lastModified: o.lastModified });
    token = r.isTruncated ? r.nextContinuationToken : undefined;
  } while (token);
  return out;
}

export async function ensureGuestTool(sbx: Sandbox, tool: string, pkg = tool): Promise<boolean> {
  const have = await sbx.sh(`command -v ${tool}`, { allowFail: true });
  if (have.exit_code === 0) return true;
  const r = await sbx.sh(`(apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ${pkg}) >/dev/null 2>&1; command -v ${tool}`, { allowFail: true, timeoutMs: 180_000 });
  return r.exit_code === 0;
}
