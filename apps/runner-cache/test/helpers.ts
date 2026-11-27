// Test harness: the runner cache on an ephemeral localhost port, HS256 runtime
// tokens it accepts in test mode, static VM bindings keyed by guest address,
// and a tiny Twirp client.
//
// Every VM shares the loopback address here, so the harness says which VM is
// calling: a raw request names it in `x-test-vm`; the real toolkit (which
// sends no such header) is the VM last chosen with setVm().
import { SignJWT } from 'jose';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier, type VmBinding } from '../src/auth.ts';
import { createRunnerCache, type RunnerCacheConfig } from '../src/server.ts';
import type { StoreOptions } from '../src/store.ts';
import {
  contentTypeOf, decodeResponse, encodeRequest, TWIRP_PREFIX, type Encoding, type Method, type Req, type Res,
} from '../src/twirp.ts';

export const TEST_JWT_SECRET = 'runner-cache-test-secret-do-not-use';
export const URL_KEY = 'runner-cache-test-url-key';

export const ORG = 'org_acme', OTHER_ORG = 'org_other';
export const REPO = 1001, OWNER = 77, FORK_REPO = 2002, OTHER_REPO = 3003;
/** The default VM: a runner of ORG for REPO. */
export const VM_MAIN = '10.42.0.10';

type Ac = Array<{ Scope: string; Permission: number }>;

/** What GitHub puts in `ac` for a push to `branch` (default branch `main`). */
export const acPush = (branch: string, def = 'main'): Ac =>
  branch === def ? [{ Scope: `refs/heads/${def}`, Permission: 3 }]
    : [{ Scope: `refs/heads/${branch}`, Permission: 3 }, { Scope: `refs/heads/${def}`, Permission: 1 }];
/** pull_request #n into `base`: write the PR merge ref, read the base. */
export const acPr = (n: number, base = 'main', def = 'main'): Ac => {
  const out: Ac = [{ Scope: `refs/pull/${n}/merge`, Permission: 3 }, { Scope: `refs/heads/${base}`, Permission: 1 }];
  if (base !== def) out.push({ Scope: `refs/heads/${def}`, Permission: 1 });
  return out;
};

export async function mintToken(o: { ac: Ac; repoId?: number | null; ownerId?: number; expS?: number; secret?: string }): Promise<string> {
  const claims: Record<string, unknown> = { ac: JSON.stringify(o.ac) };
  if (o.repoId !== null) claims.repository_id = String(o.repoId ?? REPO);
  if (o.ownerId !== undefined) claims.repository_owner_id = String(o.ownerId);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + (o.expS ?? 3600))
    .sign(new TextEncoder().encode(o.secret ?? TEST_JWT_SECRET));
}

let sbx = 0;
export const binding = (b: Partial<VmBinding> = {}): VmBinding => ({
  sandboxId: `sbx_test${++sbx}`, orgId: ORG, repoId: REPO, ownerId: OWNER, repo: 'acme/app', runnerName: `pt-runner-${sbx}`,
  enriched: true, event: 'push', headRepoId: REPO, runId: 1, jobId: 1, ...b,
});

export function tmp(prefix = 'runner-cache-test-'): string {
  // realpath: macOS tmp is a symlink (/var → /private/var) and the toolkit
  // resolves cache paths relative to GITHUB_WORKSPACE.
  return realpathSync(mkdtempSync(join(process.env.RUNNER_CACHE_TEST_TMP ?? tmpdir(), prefix)));
}

export type Stack = Awaited<ReturnType<typeof startStack>>;

export async function startStack(o: { cache?: Partial<RunnerCacheConfig>; store?: Omit<StoreOptions, 'dir'>; dir?: string } = {}) {
  const dir = o.dir ?? tmp();
  const bindings = new StaticBindings();
  bindings.set(VM_MAIN, binding());
  let current = VM_MAIN;
  const rc = createRunnerCache({
    store: { dir, ...o.store },
    urlKey: URL_KEY,
    verifier: hs256Verifier(TEST_JWT_SECRET),
    bindings,
    clientAddress: (req) => req.headers.get('x-test-vm') ?? current,
    resultsUpstream: '',
    bindingWaitMs: 300,
    ...o.cache,
  });
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch, maxRequestBodySize: 1024 ** 3, idleTimeout: 255 });
  return {
    dir, bindings, rc,
    url: `http://127.0.0.1:${server.port}`,
    /** The VM the real toolkit calls as from now on. */
    setVm(ip: string) { current = ip; },
    /** Stop serving and close the store; the disk stays (a restart reopens it). */
    async halt() {
      server.stop(true);
      try { rc.close(); } catch { /* already closed */ }
    },
    async stop() {
      server.stop(true);
      try { rc.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Call a CacheService method the way the toolkit (JSON) or BuildKit (protobuf) would. */
export async function twirp<M extends Method>(base: string, method: M, req: Req[M], o: { token: string; vm?: string; enc?: Encoding }): Promise<Res[M]> {
  const enc = o.enc ?? 'json';
  const headers: Record<string, string> = { 'content-type': contentTypeOf(enc), authorization: `Bearer ${o.token}` };
  if (o.vm) headers['x-test-vm'] = o.vm;
  const r = await fetch(`${base}${TWIRP_PREFIX}${method}`, { method: 'POST', headers, body: encodeRequest(method, req, enc) as BodyInit });
  if (r.status !== 200) throw new Error(`twirp ${method}: HTTP ${r.status}`);
  return decodeResponse(method, new Uint8Array(await r.arrayBuffer()), enc);
}

/** Full save through the Azure-shaped blob API: single shot, or blocks + blocklist. */
export async function save(base: string, o: { token: string; vm: string; key: string; version?: string; data: Uint8Array; blockSize?: number; shuffle?: boolean; sdk?: boolean }) {
  const version = o.version ?? 'v1';
  const c = await twirp(base, 'CreateCacheEntry', { key: o.key, version }, o);
  if (!c.ok) return { ok: false as const, stage: 'create', message: c.message };
  const put = await putBlob(c.signedUploadUrl, o.vm, o.data, o.blockSize, o.shuffle, o.sdk);
  if (!put) return { ok: false as const, stage: 'upload', message: 'upload failed' };
  const f = await twirp(base, 'FinalizeCacheEntryUpload', { key: o.key, version, sizeBytes: o.data.length }, o);
  if (!f.ok) return { ok: false as const, stage: 'finalize', message: f.message };
  return { ok: true as const, entryId: f.entryId };
}

/** Block id as the Azure JS SDK makes it: base64("<uuid><12-digit index>"). */
export const sdkBlockId = (prefix: string, i: number) => Buffer.from(prefix + String(i).padStart(12, '0')).toString('base64');

export async function putBlob(url: string, vm: string, data: Uint8Array, blockSize?: number, shuffle = false, sdk = false): Promise<boolean> {
  const h = { 'x-test-vm': vm };
  if (!blockSize) {
    const r = await fetch(url, { method: 'PUT', headers: { ...h, 'x-ms-blob-type': 'BlockBlob' }, body: data as BodyInit });
    return r.status === 201;
  }
  const ids: string[] = [];
  const blocks: Array<[string, Uint8Array]> = [];
  const prefix = crypto.randomUUID();
  for (let i = 0, n = 0; i < data.length; i += blockSize, n++) {
    const id = sdk ? sdkBlockId(prefix, n) : Buffer.from(`block-${String(n).padStart(6, '0')}`).toString('base64');
    ids.push(id);
    blocks.push([id, data.subarray(i, i + blockSize)]);
  }
  if (shuffle) blocks.reverse();
  for (const [id, b] of blocks) {
    const r = await fetch(`${url}&comp=block&blockid=${encodeURIComponent(id)}`, { method: 'PUT', headers: h, body: b as BodyInit });
    if (r.status !== 201) return false;
  }
  const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map(i => `<Latest>${i}</Latest>`).join('')}</BlockList>`;
  const r = await fetch(`${url}&comp=blocklist`, { method: 'PUT', headers: h, body: xml });
  return r.status === 201;
}

export async function restore(base: string, o: { token: string; vm: string; key: string; restoreKeys?: string[]; version?: string; enc?: Encoding }) {
  const g = await twirp(base, 'GetCacheEntryDownloadURL', { key: o.key, restoreKeys: o.restoreKeys ?? [], version: o.version ?? 'v1' }, o);
  if (!g.ok) return null;
  const r = await fetch(g.signedDownloadUrl, { headers: { 'x-test-vm': o.vm } });
  if (r.status !== 200) throw new Error(`download HTTP ${r.status}`);
  return { matchedKey: g.matchedKey, data: new Uint8Array(await r.arrayBuffer()), url: g.signedDownloadUrl };
}

export const bytes = (s: string) => new TextEncoder().encode(s);
export const text = (b: Uint8Array) => new TextDecoder().decode(b);
export const rand = (n: number) => new Uint8Array(randomBytes(n));
export const sha = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
