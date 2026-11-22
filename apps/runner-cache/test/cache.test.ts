// Runner cache semantics over real HTTP: scoping, tenancy, immutability,
// concurrency, partial uploads, eviction, auth. Each request names the VM it
// stands for (x-test-vm, the guest address the bindings are keyed by).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import {
  acPr, acPush, binding, bytes, FORK_REPO, mintToken, ORG, OTHER_ORG, OTHER_REPO, OWNER, putBlob, rand, REPO,
  restore, save, sdkBlockId, sha, startStack, text, twirp, VM_MAIN, type Stack,
} from './helpers.ts';

let s: Stack;
let mainTok: string, featTok: string;
const VM = VM_MAIN;
const T = { orgId: ORG, repoId: REPO };

beforeEach(async () => {
  s = await startStack();
  mainTok = await mintToken({ ac: acPush('main') });
  featTok = await mintToken({ ac: acPush('feat') });
});
afterEach(async () => { await s.stop(); });

const base = () => s.url;

describe('round trip and immutability', () => {
  test('save then restore returns identical bytes; cache-hit on exact key', async () => {
    const data = rand(300_000);
    expect((await save(base(), { token: mainTok, vm: VM, key: 'k1', data })).ok).toBe(true);
    const r = await restore(base(), { token: mainTok, vm: VM, key: 'k1' });
    expect(r?.matchedKey).toBe('k1');
    expect(sha(r!.data)).toBe(sha(data));
  });

  test('a committed key is immutable: a second save is refused and content is unchanged', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('first') });
    const second = await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('second') });
    expect(second).toMatchObject({ ok: false, stage: 'create' });
    expect(text((await restore(base(), { token: mainTok, vm: VM, key: 'k' }))!.data)).toBe('first');
  });

  test('version is part of the identity: other version misses, and can be saved separately', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', version: 'gzip-v', data: bytes('g') });
    expect(await restore(base(), { token: mainTok, vm: VM, key: 'k', version: 'zstd-v' })).toBeNull();
    expect((await save(base(), { token: mainTok, vm: VM, key: 'k', version: 'zstd-v', data: bytes('z') })).ok).toBe(true);
    expect(text((await restore(base(), { token: mainTok, vm: VM, key: 'k', version: 'zstd-v' }))!.data)).toBe('z');
  });

  test('protobuf encoding (BuildKit / go-actions-cache) works end to end', async () => {
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'pb', version: 'v1' }, { token: mainTok, vm: VM, enc: 'protobuf' });
    expect(c.ok).toBe(true);
    expect(await putBlob(c.signedUploadUrl, VM, bytes('proto'))).toBe(true);
    const f = await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'pb', version: 'v1', sizeBytes: 5 }, { token: mainTok, vm: VM, enc: 'protobuf' });
    expect(f.ok).toBe(true);
    expect(Number(f.entryId)).toBeGreaterThan(0);
    const r = await restore(base(), { token: mainTok, vm: VM, key: 'pb', enc: 'protobuf' });
    expect(text(r!.data)).toBe('proto');
  });

  test('blocks are assembled in blocklist order, not arrival order', async () => {
    const data = rand(1_000_000);
    expect((await save(base(), { token: mainTok, vm: VM, key: 'blk', data, blockSize: 65_536, shuffle: true })).ok).toBe(true);
    expect(sha((await restore(base(), { token: mainTok, vm: VM, key: 'blk' }))!.data)).toBe(sha(data));
  });

  test('Azure-SDK block ids: written in place, in order or reversed (block 0 last), byte-identical', async () => {
    for (const shuffle of [false, true]) {
      const data = rand(1_000_000 + 12_345);
      const r = await save(base(), { token: mainTok, vm: VM, key: `sdk-${shuffle}`, data, blockSize: 100_000, shuffle, sdk: true });
      expect(r.ok).toBe(true);
      expect(sha((await restore(base(), { token: mainTok, vm: VM, key: `sdk-${shuffle}` }))!.data)).toBe(sha(data));
    }
  });

  test('Azure-SDK block ids: out-of-order blocklist, cut-off block, inconsistent sizes are all refused', async () => {
    const prefix = crypto.randomUUID();
    const put = (url: string, i: number, body: Uint8Array) =>
      fetch(`${url}&comp=block&blockid=${encodeURIComponent(sdkBlockId(prefix, i))}`, { method: 'PUT', headers: { 'x-test-vm': VM }, body: body as BodyInit });
    const list = (url: string, idx: number[]) =>
      fetch(`${url}&comp=blocklist`, { method: 'PUT', headers: { 'x-test-vm': VM }, body: `<BlockList>${idx.map(i => `<Latest>${sdkBlockId(prefix, i)}</Latest>`).join('')}</BlockList>` });
    // out of order
    let c = await twirp(base(), 'CreateCacheEntry', { key: 'o', version: 'v1' }, { token: mainTok, vm: VM });
    for (const i of [0, 1, 2]) expect((await put(c.signedUploadUrl, i, rand(1000))).status).toBe(201);
    expect((await list(c.signedUploadUrl, [0, 2, 1])).status).toBe(400);
    // a middle block shorter than block 0
    c = await twirp(base(), 'CreateCacheEntry', { key: 'i', version: 'v1' }, { token: mainTok, vm: VM });
    await put(c.signedUploadUrl, 0, rand(1000)); await put(c.signedUploadUrl, 1, rand(500)); await put(c.signedUploadUrl, 2, rand(1000));
    expect((await list(c.signedUploadUrl, [0, 1, 2])).status).toBe(400);
    // a retried block is fine; a never-sent one is not
    c = await twirp(base(), 'CreateCacheEntry', { key: 'r', version: 'v1' }, { token: mainTok, vm: VM });
    const b0 = rand(1000), b1 = rand(300);
    await put(c.signedUploadUrl, 0, b0); await put(c.signedUploadUrl, 0, b0); await put(c.signedUploadUrl, 1, b1);
    expect((await list(c.signedUploadUrl, [0, 1, 2])).status).toBe(400);
    expect((await list(c.signedUploadUrl, [0, 1])).status).toBe(201);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'r', version: 'v1', sizeBytes: 1300 }, { token: mainTok, vm: VM })).ok).toBe(true);
    const got = await restore(base(), { token: mainTok, vm: VM, key: 'r' });
    expect(sha(got!.data)).toBe(sha(new Uint8Array([...b0, ...b1])));
  });

  test('ranged GET and HEAD on the download url', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'r', data: bytes('0123456789') });
    const r = await restore(base(), { token: mainTok, vm: VM, key: 'r' });
    const part = await fetch(r!.url, { headers: { 'x-test-vm': VM, range: 'bytes=2-5' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(await part.text()).toBe('2345');
    const tail = await fetch(r!.url, { headers: { 'x-test-vm': VM, range: 'bytes=-3' } });
    expect(await tail.text()).toBe('789');
    const head = await fetch(r!.url, { method: 'HEAD', headers: { 'x-test-vm': VM } });
    expect(head.headers.get('content-length')).toBe('10');
    expect(head.headers.get('accept-ranges')).toBe('bytes');
  });
});

describe('restore-keys and prefix matching, in GitHub order', () => {
  const put = async (key: string, data = key, tok = mainTok) => {
    const r = await save(base(), { token: tok, vm: VM, key, data: bytes(data) });
    expect(r.ok).toBe(true);
    await Bun.sleep(3); // distinct created times
  };
  const hit = async (key: string, restoreKeys: string[] = [], tok = mainTok) =>
    (await restore(base(), { token: tok, vm: VM, key, restoreKeys }))?.matchedKey ?? null;

  test('exact match beats a newer prefix match', async () => {
    await put('npm-abc');
    await put('npm-abcdef');
    expect(await hit('npm-abc')).toBe('npm-abc');
  });

  test('primary key is itself prefix-matched (newest wins) before restore keys', async () => {
    await put('npm-linux-1');
    await put('npm-linux-2');
    await put('other-exact');
    expect(await hit('npm-linux-', ['other-exact'])).toBe('npm-linux-2');
  });

  test('restore keys are tried in order; each prefix returns the newest match', async () => {
    await put('deps-a-1');
    await put('deps-b-1');
    await put('deps-b-2');
    await put('deps-a-2');
    expect(await hit('deps-zzz', ['deps-b-', 'deps-a-'])).toBe('deps-b-2');
    expect(await hit('deps-zzz', ['deps-a-', 'deps-b-'])).toBe('deps-a-2');
    expect(await hit('deps-zzz', ['deps-'])).toBe('deps-a-2');
    expect(await hit('deps-zzz', ['nope-'])).toBeNull();
  });

  test('matching is byte-wise and case-sensitive; % and _ are not wildcards', async () => {
    await put('Linux-x');
    await put('a%b-1');
    await put('a_b-1');
    expect(await hit('linux-')).toBeNull();
    expect(await hit('Linux-')).toBe('Linux-x');
    expect(await hit('a%')).toBe('a%b-1');
    expect(await hit('a_')).toBe('a_b-1');
    expect(await hit('aXb')).toBeNull();
  });

  test('scope-major: a current-branch restore-key hit beats an exact hit on the default branch', async () => {
    await put('key-exact', 'main-exact', mainTok);
    await put('key-feat-1', 'feat-partial', featTok);
    expect(await hit('key-exact', ['key-'], featTok)).toBe('key-feat-1');
  });

  test('a dangling row (blob gone) self-heals and the lookup continues', async () => {
    await put('heal-1');
    await put('heal-2');
    const e = (await s.rc.store.list(T)).find(e => e.key === 'heal-2')!;
    rmSync(s.rc.store.blobPath(e));
    expect(await hit('heal-')).toBe('heal-1');
    expect((await s.rc.store.list(T)).some(e => e.key === 'heal-2')).toBe(false);
  });
});

describe('branch scoping', () => {
  test('a feature branch falls back to the default branch', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('main') });
    expect(text((await restore(base(), { token: featTok, vm: VM, key: 'k' }))!.data)).toBe('main');
  });

  test('a feature branch prefers its own entry over main', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('main') });
    await save(base(), { token: featTok, vm: VM, key: 'k', data: bytes('feat') });
    expect(text((await restore(base(), { token: featTok, vm: VM, key: 'k' }))!.data)).toBe('feat');
    expect(text((await restore(base(), { token: mainTok, vm: VM, key: 'k' }))!.data)).toBe('main');
  });

  test('main never sees a feature branch entry; siblings never see each other', async () => {
    await save(base(), { token: featTok, vm: VM, key: 'k', data: bytes('feat') });
    expect(await restore(base(), { token: mainTok, vm: VM, key: 'k' })).toBeNull();
    const other = await mintToken({ ac: acPush('other') });
    expect(await restore(base(), { token: other, vm: VM, key: 'k' })).toBeNull();
  });

  test('a PR reads its base branch', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('main') });
    const pr = await mintToken({ ac: acPr(5) });
    s.bindings.set('vm-pr', binding({ event: 'pull_request', headRepoId: FORK_REPO }));
    expect(text((await restore(base(), { token: pr, vm: 'vm-pr', key: 'k' }))!.data)).toBe('main');
  });
});

describe('fork PRs and untrusted events', () => {
  test('a fork PR can write its own PR scope, which main never reads', async () => {
    s.bindings.set('vm-fork', binding({ event: 'pull_request', headRepoId: FORK_REPO }));
    const pr = await mintToken({ ac: acPr(9) });
    expect((await save(base(), { token: pr, vm: 'vm-fork', key: 'poison', data: bytes('evil') })).ok).toBe(true);
    expect(await restore(base(), { token: mainTok, vm: VM, key: 'poison' })).toBeNull();
    expect(text((await restore(base(), { token: pr, vm: 'vm-fork', key: 'poison' }))!.data)).toBe('evil');
  });

  test('zero cross-scope hits in 200 attempts from a fork PR', async () => {
    s.bindings.set('vm-fork', binding({ event: 'pull_request', headRepoId: FORK_REPO }));
    const pr = await mintToken({ ac: acPr(9) });
    for (let i = 0; i < 20; i++) await save(base(), { token: pr, vm: 'vm-fork', key: `p-${i}`, data: bytes(String(i)) });
    let hits = 0;
    for (let i = 0; i < 200; i++) if (await restore(base(), { token: mainTok, vm: VM, key: `p-${i % 20}`, restoreKeys: ['p-'] })) hits++;
    expect(hits).toBe(0);
  });

  test('a token that (wrongly) grants main write to a fork-head job is denied by the trust gate', async () => {
    s.bindings.set('vm-fork', binding({ event: 'push', headRepoId: FORK_REPO }));
    const r = await save(base(), { token: mainTok, vm: 'vm-fork', key: 'k', data: bytes('x') });
    expect(r).toMatchObject({ ok: false, stage: 'create' });
    if (!r.ok) expect(r.message).toStartWith('cache write denied:');
  });

  test('pull_request_target / workflow_run with a main-write token are denied', async () => {
    for (const ev of ['pull_request_target', 'workflow_run', 'issue_comment']) {
      s.bindings.set(`vm-${ev}`, binding({ event: ev, headRepoId: REPO }));
      const r = await save(base(), { token: mainTok, vm: `vm-${ev}`, key: `k-${ev}`, data: bytes('x') });
      expect(r.ok).toBe(false);
    }
    expect(await s.rc.store.list(T)).toHaveLength(0);
  });

  test('a branch write before the binding is enriched waits, then fails closed', async () => {
    s.bindings.set('vm-new', binding({ enriched: false, event: null, headRepoId: null }));
    const t0 = Date.now();
    const r = await save(base(), { token: mainTok, vm: 'vm-new', key: 'k', data: bytes('x') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toBe('cache write denied: binding pending');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  test('enrichment landing during the wait lets the write through', async () => {
    const late = binding({ enriched: false, event: null, headRepoId: null });
    s.bindings.set('vm-late', late);
    setTimeout(() => s.bindings.set('vm-late', { ...late, enriched: true, event: 'push', headRepoId: REPO }), 100);
    expect((await save(base(), { token: mainTok, vm: 'vm-late', key: 'k', data: bytes('x') })).ok).toBe(true);
  });

  test('an answer about another sandbox at that address during the wait is not this caller\'s', async () => {
    s.bindings.set('vm-swap', binding({ enriched: false, event: null, headRepoId: null }));
    // The VM went away and a new one took its address: its binding never enriches this caller's save.
    setTimeout(() => s.bindings.set('vm-swap', binding()), 100);
    expect((await save(base(), { token: mainTok, vm: 'vm-swap', key: 'k2', data: bytes('x') })).ok).toBe(false);
  });

  test('the enriched write lands with the job\'s provenance', async () => {
    s.bindings.set('vm-prov', binding({ runId: 77, jobId: 88, sha: 'abc123' }));
    expect((await save(base(), { token: mainTok, vm: 'vm-prov', key: 'k', data: bytes('x') })).ok).toBe(true);
    const e = (await s.rc.store.list(T))[0]!;
    expect({ run: e.run_id, job: e.job_id, event: e.event, sha: e.sha, trusted: e.trusted }).toEqual({ run: '77', job: '88', event: 'push', sha: 'abc123', trusted: 1 });
  });

  test('reads are fail-open on enrichment', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('x') });
    s.bindings.set('vm-new', binding({ enriched: false, event: null, headRepoId: null }));
    expect(await restore(base(), { token: mainTok, vm: 'vm-new', key: 'k' })).not.toBeNull();
  });
});

describe('tenancy and auth', () => {
  test('cross-repo: a token for repo A on a VM bound to repo B gets nothing', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('x') });
    s.bindings.set('vm-other', binding({ repoId: OTHER_REPO, headRepoId: OTHER_REPO }));
    expect(await restore(base(), { token: mainTok, vm: 'vm-other', key: 'k' })).toBeNull();
    const otherTok = await mintToken({ ac: acPush('main'), repoId: OTHER_REPO });
    expect(await restore(base(), { token: otherTok, vm: 'vm-other', key: 'k' })).toBeNull();
    expect((await save(base(), { token: mainTok, vm: 'vm-other', key: 'k2', data: bytes('x') })).ok).toBe(false);
  });

  test('cross-org: another org running jobs of the same repository neither reads nor overwrites this org\'s entries', async () => {
    expect((await save(base(), { token: mainTok, vm: VM, key: 'shared-name', data: bytes('org a') })).ok).toBe(true);
    s.bindings.set('vm-org-b', binding({ orgId: OTHER_ORG }));
    // Same GitHub repository id, same scopes, a valid token for it: still nothing.
    expect(await restore(base(), { token: mainTok, vm: 'vm-org-b', key: 'shared-name' })).toBeNull();
    expect(await restore(base(), { token: mainTok, vm: 'vm-org-b', key: 'x', restoreKeys: ['shared', ''] })).toBeNull();
    // Its own save of the same key is its own entry; org A's is untouched.
    expect((await save(base(), { token: mainTok, vm: 'vm-org-b', key: 'shared-name', data: bytes('org b') })).ok).toBe(true);
    expect(text((await restore(base(), { token: mainTok, vm: 'vm-org-b', key: 'shared-name' }))!.data)).toBe('org b');
    expect(text((await restore(base(), { token: mainTok, vm: VM, key: 'shared-name' }))!.data)).toBe('org a');
    expect(await s.rc.store.list({ orgId: OTHER_ORG, repoId: REPO })).toHaveLength(1);
    expect(await s.rc.store.list(T)).toHaveLength(1);
  });

  test('blob URLs are bound to org + repo + sandbox + expiry: replay, forgery and guessing all fail (500 attempts)', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('secret') });
    const r = await restore(base(), { token: mainTok, vm: VM, key: 'k' });
    const u = new URL(r!.url);
    s.bindings.set('vm-b', binding({ repoId: OTHER_REPO }));
    s.bindings.set('vm-c', binding({ orgId: OTHER_ORG }));
    s.bindings.set('vm-d', binding());   // same org and repository, another sandbox
    let ok = 0;
    for (let i = 0; i < 500; i++) {
      const variant = i % 6;
      let url = r!.url, vm = VM;
      if (variant === 0) vm = 'vm-b';                                             // replay from another repository's VM
      if (variant === 1) url = r!.url.replace(/sig=[^&]+/, 'sig=AAAA' + i);       // forged sig
      if (variant === 2) url = r!.url.replace(/exp=\d+/, `exp=${Number(u.searchParams.get('exp')) + 1000}`); // extended expiry
      if (variant === 3) url = r!.url.replace(/\/d\/[0-9a-f]{32}/, `/d/${crypto.randomUUID().replace(/-/g, '')}`); // guessed id
      if (variant === 4) vm = 'vm-c';                                             // another org's VM
      if (variant === 5) vm = 'vm-d';                                             // another VM of the same repository
      const res = await fetch(url, { headers: { 'x-test-vm': vm } });
      if (res.status === 200) ok++;
      await res.arrayBuffer();
    }
    expect(ok).toBe(0);
  });

  test('expired runtime token, wrong signing key, an address that is no runner VM: all misses', async () => {
    await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('x') });
    const expired = await mintToken({ ac: acPush('main'), expS: -3600 });
    const forged = await mintToken({ ac: acPush('main'), secret: 'not-the-key' });
    expect(await restore(base(), { token: expired, vm: VM, key: 'k' })).toBeNull();
    expect(await restore(base(), { token: forged, vm: VM, key: 'k' })).toBeNull();
    expect(await restore(base(), { token: mainTok, vm: '10.42.9.9', key: 'k' })).toBeNull();
  });

  test('owner claim must match the VM\'s repository owner', async () => {
    const wrongOwner = await mintToken({ ac: acPush('main'), ownerId: OWNER + 1 });
    expect((await save(base(), { token: wrongOwner, vm: VM, key: 'k', data: bytes('x') })).ok).toBe(false);
    const rightOwner = await mintToken({ ac: acPush('main'), ownerId: OWNER });
    expect((await save(base(), { token: rightOwner, vm: VM, key: 'k', data: bytes('x') })).ok).toBe(true);
  });

  test('a token without repository_id is refused by default', async () => {
    const noRepo = await mintToken({ ac: acPush('main'), repoId: null });
    expect((await save(base(), { token: noRepo, vm: VM, key: 'k', data: bytes('x') })).ok).toBe(false);
  });

  test('every Twirp answer is HTTP 200, even for malformed bodies', async () => {
    const r = await fetch(`${base()}/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mainTok}`, 'x-test-vm': VM }, body: '{not json',
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { ok: boolean }).ok).toBe(false);
  });

  test('key validation: commas and >512 chars refused', async () => {
    expect((await save(base(), { token: mainTok, vm: VM, key: 'a,b', data: bytes('x') })).ok).toBe(false);
    expect((await save(base(), { token: mainTok, vm: VM, key: 'x'.repeat(513), data: bytes('x') })).ok).toBe(false);
  });
});

describe('concurrent writers', () => {
  test('10 lanes create the same key at once: exactly one gets the lease', async () => {
    const vms = Array.from({ length: 10 }, (_, i) => `vm-lane-${i}`);
    for (const v of vms) s.bindings.set(v, binding());
    const res = await Promise.all(vms.map(vm => twirp(base(), 'CreateCacheEntry', { key: 'race', version: 'v1' }, { token: mainTok, vm })));
    expect(res.filter(r => r.ok)).toHaveLength(1);
  });

  test('20 trials × 10 full saves with distinct content: one committed entry, restore matches the winner, never corrupt', async () => {
    const vms = Array.from({ length: 10 }, (_, i) => `vm-lane-${i}`);
    for (const v of vms) s.bindings.set(v, binding());
    for (let t = 0; t < 20; t++) {
      const payloads = vms.map(() => rand(50_000 + Math.floor(Math.random() * 50_000)));
      const results = await Promise.all(vms.map((vm, i) =>
        save(base(), { token: mainTok, vm, key: `race-${t}`, data: payloads[i]!, blockSize: i % 2 ? 16_384 : undefined })));
      const winners = results.map((r, i) => (r.ok ? i : -1)).filter(i => i >= 0);
      expect(winners).toHaveLength(1);
      const got = await restore(base(), { token: mainTok, vm: VM, key: `race-${t}` });
      expect(sha(got!.data)).toBe(sha(payloads[winners[0]!]!));
    }
    expect((await s.rc.store.list(T)).filter(e => e.state === 'committed')).toHaveLength(20);
  });

  test('a crashed writer\'s expired lease is taken over; the old writer can no longer upload or finalize', async () => {
    await s.stop();
    s = await startStack({ store: { leaseMs: 300 } });
    s.bindings.set('vm-a', binding());
    s.bindings.set('vm-b', binding());
    const a = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: 'vm-a' });
    expect(a.ok).toBe(true);
    expect(await putBlob(a.signedUploadUrl, 'vm-a', bytes('AAAA'))).toBe(true);
    await Bun.sleep(350);
    const b = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: 'vm-b' });
    expect(b.ok).toBe(true);
    // A wakes up: its URL is dead and its finalize finds nothing it owns.
    expect(await putBlob(a.signedUploadUrl, 'vm-a', bytes('AAAA'))).toBe(false);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 4 }, { token: mainTok, vm: 'vm-a' })).ok).toBe(false);
    expect(await putBlob(b.signedUploadUrl, 'vm-b', bytes('BBBBBB'))).toBe(true);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 6 }, { token: mainTok, vm: 'vm-b' })).ok).toBe(true);
    expect(text((await restore(base(), { token: mainTok, vm: VM, key: 'k' }))!.data)).toBe('BBBBBB');
  });

  test('another VM cannot upload into or finalize someone else\'s lease', async () => {
    s.bindings.set('vm-a', binding());
    s.bindings.set('vm-x', binding());
    const a = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: 'vm-a' });
    expect(await putBlob(a.signedUploadUrl, 'vm-x', bytes('evil'))).toBe(false);
    expect(await putBlob(a.signedUploadUrl, 'vm-a', bytes('good'))).toBe(true);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 4 }, { token: mainTok, vm: 'vm-x' })).ok).toBe(false);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 4 }, { token: mainTok, vm: 'vm-a' })).ok).toBe(true);
  });
});

describe('partial and aborted uploads', () => {
  test('finalize with nothing uploaded fails and frees the key for the next writer', async () => {
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: VM });
    expect(c.ok).toBe(true);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 10 }, { token: mainTok, vm: VM })).ok).toBe(false);
    expect(await restore(base(), { token: mainTok, vm: VM, key: 'k' })).toBeNull();
    expect((await save(base(), { token: mainTok, vm: VM, key: 'k', data: bytes('next') })).ok).toBe(true);
  });

  test('size mismatch at finalize is rejected', async () => {
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: VM });
    await putBlob(c.signedUploadUrl, VM, bytes('12345'));
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 6 }, { token: mainTok, vm: VM })).ok).toBe(false);
    expect(await restore(base(), { token: mainTok, vm: VM, key: 'k' })).toBeNull();
  });

  test('blocklist naming a block that never arrived is refused; no partial entry', async () => {
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: VM });
    const id = Buffer.from('block-000000').toString('base64');
    await fetch(`${c.signedUploadUrl}&comp=block&blockid=${id}`, { method: 'PUT', headers: { 'x-test-vm': VM }, body: 'abc' });
    const missing = Buffer.from('block-000001').toString('base64');
    const r = await fetch(`${c.signedUploadUrl}&comp=blocklist`, {
      method: 'PUT', headers: { 'x-test-vm': VM }, body: `<BlockList><Latest>${id}</Latest><Latest>${missing}</Latest></BlockList>`,
    });
    expect(r.status).toBe(400);
    expect((await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'k', version: 'v1', sizeBytes: 3 }, { token: mainTok, vm: VM })).ok).toBe(false);
  });

  test('a block cut off mid-body is not staged (declared length > bytes sent)', async () => {
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: VM });
    const u = new URL(c.signedUploadUrl);
    const id = encodeURIComponent(Buffer.from('block-000000').toString('base64'));
    // Raw socket: promise 1000 bytes, send 100, hang up.
    await new Promise<void>((resolve) => {
      Bun.connect({
        hostname: u.hostname, port: Number(u.port),
        socket: {
          open(sock) {
            sock.write(`PUT ${u.pathname}${u.search}&comp=block&blockid=${id} HTTP/1.1\r\nHost: x\r\nx-test-vm: ${VM}\r\nContent-Length: 1000\r\n\r\n`);
            sock.write('x'.repeat(100));
            setTimeout(() => { sock.end(); resolve(); }, 100);
          },
          data() {}, close() { resolve(); }, error() { resolve(); },
        },
      });
    });
    await Bun.sleep(100);
    const e = (await s.rc.store.list(T))[0]!;
    const blocks = join(s.rc.store.stagingDir(e.upload_id!), 'blocks');
    const staged = existsSync(blocks) ? readdirSync(blocks).filter(f => !f.endsWith('.tmp')) : [];
    expect(staged).toHaveLength(0);
  });

  test('an SDK-format block cut off mid-body leaves no marker: the blocklist is refused', async () => {
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: VM });
    const u = new URL(c.signedUploadUrl);
    const prefix = crypto.randomUUID();
    const id = encodeURIComponent(sdkBlockId(prefix, 0));
    await new Promise<void>((resolve) => {
      Bun.connect({
        hostname: u.hostname, port: Number(u.port),
        socket: {
          open(sock) {
            sock.write(`PUT ${u.pathname}${u.search}&comp=block&blockid=${id} HTTP/1.1\r\nHost: x\r\nx-test-vm: ${VM}\r\nContent-Length: 1000\r\n\r\n`);
            sock.write('x'.repeat(100));
            setTimeout(() => { sock.end(); resolve(); }, 100);
          },
          data() {}, close() { resolve(); }, error() { resolve(); },
        },
      });
    });
    await Bun.sleep(100);
    const r = await fetch(`${c.signedUploadUrl}&comp=blocklist`, { method: 'PUT', headers: { 'x-test-vm': VM }, body: `<BlockList><Latest>${sdkBlockId(prefix, 0)}</Latest></BlockList>` });
    expect(r.status).toBe(400);
  });

  test('lease reaper removes crashed uploads and their staging; staging GC removes orphans', async () => {
    await s.stop();
    s = await startStack({ store: { leaseMs: 100, stagingGcMs: 0 } });
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'k', version: 'v1' }, { token: mainTok, vm: VM });
    await putBlob(c.signedUploadUrl, VM, bytes('half'), 2);
    const e = (await s.rc.store.list(T))[0]!;
    expect(existsSync(s.rc.store.stagingDir(e.upload_id!))).toBe(true);
    await Bun.sleep(150);
    expect((await s.rc.housekeeping()).reaped).toBe(1);
    expect(existsSync(s.rc.store.stagingDir(e.upload_id!))).toBe(false);
    expect(await s.rc.store.list(T)).toHaveLength(0);
    const orphan = s.rc.store.stagingDir('deadbeef'.repeat(4));
    await Bun.write(join(orphan, 'assembled'), 'x');
    utimesSync(orphan, new Date(0), new Date(0));
    expect(await s.rc.store.gcStaging()).toBe(1);
  });

  test('orphan GC running between finalize\'s rename and its commit does not delete the new blob', async () => {
    // Run the hourly orphan sweep at the worst moment: the blob is already at
    // its final path, the row is still pending.
    const store = s.rc.store as unknown as { run: (sql: string, p?: unknown[]) => number };
    const run = store.run.bind(store);
    let swept = -1;
    store.run = (sql, p) => {
      // The sweep is synchronous inside: it has finished when this returns.
      if (swept < 0 && /SET state = 'committed'/.test(sql)) void s.rc.store.gcOrphanBlobs().then(n => { swept = n; });
      return run(sql, p);
    };
    const c = await twirp(base(), 'CreateCacheEntry', { key: 'gc', version: 'v1' }, { token: mainTok, vm: VM });
    expect(await putBlob(c.signedUploadUrl, VM, bytes('live'))).toBe(true);
    const f = await twirp(base(), 'FinalizeCacheEntryUpload', { key: 'gc', version: 'v1', sizeBytes: 4 }, { token: mainTok, vm: VM });
    expect(f.ok).toBe(true);
    expect((await restore(base(), { token: mainTok, vm: VM, key: 'gc' }))?.data).toEqual(bytes('live'));
    expect(swept).toBe(0);
  });

});

describe('eviction and budgets', () => {
  const restart = async (cfg: Record<string, number>) => {
    await s.stop();
    s = await startStack({ cache: cfg });
    s.bindings.set('vm-fork', binding({ event: 'pull_request', headRepoId: FORK_REPO }));
  };

  test('a fork PR flooding the cache can never evict main\'s entries', async () => {
    await restart({ repoBudgetBytes: 100_000, prShare: 0.3 });
    for (let i = 0; i < 5; i++) await save(base(), { token: mainTok, vm: VM, key: `main-${i}`, data: rand(10_000) });
    const pr = await mintToken({ ac: acPr(1) });
    for (let i = 0; i < 40; i++) await save(base(), { token: pr, vm: 'vm-fork', key: `pr-${i}`, data: rand(10_000) });
    const u = await s.rc.store.usage(T);
    expect(u.trusted).toBe(50_000);
    expect(u.pr).toBeLessThanOrEqual(30_000);
    for (let i = 0; i < 5; i++) expect(await restore(base(), { token: mainTok, vm: VM, key: `main-${i}` })).not.toBeNull();
  });

  test('over budget: LRU among trusted entries (a recently restored entry survives)', async () => {
    await restart({ repoBudgetBytes: 35_000 });
    for (const k of ['a', 'b', 'c']) { await save(base(), { token: mainTok, vm: VM, key: k, data: rand(10_000) }); await Bun.sleep(5); }
    await restore(base(), { token: mainTok, vm: VM, key: 'a' }); // touch a
    await Bun.sleep(5);
    await save(base(), { token: mainTok, vm: VM, key: 'd', data: rand(10_000) });
    const keys = (await s.rc.store.list(T)).map(e => e.key).sort();
    expect(keys).toEqual(['a', 'c', 'd']);
  });

  test('trusted entries filling the budget make room for a PR save: it survives finalize and restores', async () => {
    await restart({ repoBudgetBytes: 100_000, prShare: 0.3 });
    for (let i = 0; i < 10; i++) { await save(base(), { token: mainTok, vm: VM, key: `main-${i}`, data: rand(10_000) }); await Bun.sleep(2); }
    expect((await s.rc.store.usage(T)).trusted).toBe(100_000);
    const pr = await mintToken({ ac: acPr(1) });
    const data = rand(10_000);
    expect((await save(base(), { token: pr, vm: 'vm-fork', key: 'turbo-pr', data })).ok).toBe(true);
    expect((await restore(base(), { token: pr, vm: 'vm-fork', key: 'turbo-pr' }))?.data).toEqual(data);
    // The least recently used trusted entry made room; the rest stay.
    const keys = (await s.rc.store.list(T)).map(e => e.key);
    expect(keys).not.toContain('main-0');
    expect(keys).toContain('main-9');
    expect(await s.rc.store.usage(T)).toEqual({ trusted: 90_000, pr: 10_000 });
    // PR saves never push trusted below its share ((1 - prShare) × budget).
    for (let i = 0; i < 6; i++) await save(base(), { token: pr, vm: 'vm-fork', key: `pr-${i}`, data: rand(10_000) });
    const u = await s.rc.store.usage(T);
    expect(u.trusted).toBe(70_000);
    expect(u.pr).toBe(30_000);
  });

  test('finalize never evicts the entry it just committed', async () => {
    await restart({ repoBudgetBytes: 100_000, prShare: 0.3 });
    const pr = await mintToken({ ac: acPr(1) });
    // One PR entry larger than the whole PR share.
    const data = rand(40_000);
    expect((await save(base(), { token: pr, vm: 'vm-fork', key: 'big', data })).ok).toBe(true);
    expect((await restore(base(), { token: pr, vm: 'vm-fork', key: 'big' }))?.data).toEqual(data);
  });

  test('the default branch\'s newest entry of each key family is not evicted to make room', async () => {
    await restart({ repoBudgetBytes: 50_000, prShare: 0.3 });
    s.bindings.set(VM, binding({ defaultBranch: 'main' }));
    s.bindings.set('vm-fork', binding({ event: 'pull_request', headRepoId: FORK_REPO, defaultBranch: 'main' }));
    // turbo-Linux-a is main's only (so newest) turbo entry, and the least recently used one.
    for (const k of ['turbo-Linux-a', 'pnpm-Linux-1', 'pnpm-Linux-2', 'pnpm-Linux-3', 'pnpm-Linux-4']) {
      await save(base(), { token: mainTok, vm: VM, key: k, data: rand(10_000) }); await Bun.sleep(2);
    }
    const pr = await mintToken({ ac: acPr(1) });
    expect((await save(base(), { token: pr, vm: 'vm-fork', key: 'pr-1', data: rand(10_000) })).ok).toBe(true);
    const keys = (await s.rc.store.list(T)).map(e => e.key).sort();
    expect(keys).toEqual(['pnpm-Linux-2', 'pnpm-Linux-3', 'pnpm-Linux-4', 'pr-1', 'turbo-Linux-a']);
  });

  test('entries idle past the TTL are evicted', async () => {
    await restart({ idleMs: 50 });
    await save(base(), { token: mainTok, vm: VM, key: 'old', data: rand(100) });
    await Bun.sleep(80);
    expect((await s.rc.housekeeping()).evicted).toBe(1);
    expect(await restore(base(), { token: mainTok, vm: VM, key: 'old' })).toBeNull();
  });

  test('box-wide cap evicts PR scopes first, then oldest', async () => {
    await restart({ maxTotalBytes: 25_000 });
    const pr = await mintToken({ ac: acPr(1) });
    await save(base(), { token: mainTok, vm: VM, key: 'm1', data: rand(10_000) });
    await save(base(), { token: pr, vm: 'vm-fork', key: 'p1', data: rand(10_000) });
    await save(base(), { token: mainTok, vm: VM, key: 'm2', data: rand(10_000) });
    await s.rc.housekeeping();
    expect((await s.rc.store.list(T)).map(e => e.key).sort()).toEqual(['m1', 'm2']);
  });

  test('rate limit degrades to {ok:false}, never 429', async () => {
    await restart({ getsPerMin: 3 });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await twirp(base(), 'GetCacheEntryDownloadURL', { key: 'x', restoreKeys: [], version: 'v1' }, { token: mainTok, vm: VM }));
    expect(results.every(r => r.ok === false)).toBe(true);
    expect(s.rc.metrics.get('rate_limited_total')).toBe(2);
  });
});
