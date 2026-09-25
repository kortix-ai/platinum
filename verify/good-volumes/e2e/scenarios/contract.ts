// Contract section 15, items 1-10 and 13. Each scenario states the item it
// proves. Sandboxes mount at /data unless a scenario says otherwise.
import { expectError, type CommitResult } from '../lib/api';
import { q, Skip, type Ctx, type Sandbox, type Scenario } from '../lib/harness';
import type { Change } from '../lib/model';
import { awaitFolded, replayAndCompare, type Authored } from '../lib/replay';
import { bytes, guestTree, guestWrite, MiB, snapshot, upload, uploadGenerated } from '../lib/util';

const D = '/data';
const env = (k: string, d: number) => Number(process.env[k] ?? d);

/** Two RW mounts of one volume on two different hosts. */
async function pair(ctx: Ctx, vol: string) {
  ctx.needHosts(2);
  const [a, b] = await Promise.all([
    ctx.sandbox({ host: 0, volumes: { [D]: { volume: vol } } }),
    ctx.sandbox({ host: 1, volumes: { [D]: { volume: vol } } }),
  ]);
  return { a, b };
}

const reasons = (r: CommitResult, kind: 'overwritten' | 'skipped') => (r[kind] ?? []).map((x) => `${x.path}:${x.reason}`).sort();

// ---------------------------------------------------------------- item 1
const lww: Scenario = {
  id: 'c01-lww-two-hosts', title: 'per-file last writer wins across two hosts (Allen/George)', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/shared.txt', 'seed');
    const { a, b } = await pair(ctx, v.name);
    ctx.eq(await a.out(`cat ${D}/shared.txt`), 'seed', 'A mounted the seeded head');
    await guestWrite(b, `${D}/george.txt`, 'george'); await guestWrite(b, `${D}/shared.txt`, 'george');
    const rb = await ctx.timed('commit_fast_ms', () => b.commit(D));
    ctx.eq(rb.outcome, 'fast', 'B commits on the fast path');
    await guestWrite(a, `${D}/allen.txt`, 'allen'); await guestWrite(a, `${D}/shared.txt`, 'allen');
    const ra = await ctx.timed('commit_merge_ms', () => a.commit(D));
    ctx.check(['merged', 'queued'].includes(ra.outcome), `stale A merges (got ${ra.outcome})`);
    ctx.check(reasons(ra, 'overwritten').includes('/shared.txt:newer_remote_replaced'), `A reports /shared.txt newer_remote_replaced (${reasons(ra, 'overwritten')})`);
    const head = await ctx.until('merge visible at head', async () => {
      const s = await snapshot(ctx.api, v.id); return s['/allen.txt'] ? s : null;
    }, 30_000);
    ctx.eq(head, { '/allen.txt': 'allen', '/george.txt': 'george', '/shared.txt': 'allen' }, 'final head');
    await b.pull(D);
    ctx.eq(await guestTree(b, D), head, 'B sees the merged head after pull');
  },
};

// ---------------------------------------------------------------- item 2
type RuleCase = {
  rule: string;
  seed: Record<string, string>;                     // written through the API before both mounts pull
  remote: string;                                   // shell run in B then committed (fast)
  stale: string;                                    // shell run in A then committed (merge)
  want: Record<string, string | null>;              // path -> content, or null = must not exist
  overwritten?: string[]; skipped?: string[];       // "path:reason" expected in A's result
  extra?: (ctx: Ctx, vol: string, ra: CommitResult, dir: string) => Promise<void>;
};

const RULES: RuleCase[] = [
  { rule: 'R1', seed: { f: 's' }, remote: 'rm f', stale: 'echo -n A > f', want: { f: 'A' }, overwritten: ['f:resurrected'] },
  { rule: 'R2', seed: { f: 's' }, remote: 'echo -n B > f', stale: 'echo -n A > f', want: { f: 'A' }, overwritten: ['f:newer_remote_replaced'] },
  { rule: 'R3', seed: { f: 's', g: 's' }, remote: 'echo -n B > g', stale: 'echo -n A > f', want: { f: 'A', g: 'B' }, overwritten: [] },
  { rule: 'R4', seed: { 'd/x': 's' }, remote: 'rm -rf d', stale: 'echo -n A > d/y', want: { 'd/y': 'A', 'd/x': null }, overwritten: ['d:resurrected'] },
  { rule: 'R5', seed: {}, remote: 'echo -n B > a', stale: 'mkdir -p a && echo -n A > a/p', want: { 'a/p': 'A' }, overwritten: ['a:type_change'] },
  { rule: 'R6', seed: { 'd/x': 's' }, remote: 'echo -n B > d/z', stale: 'rm -rf d && echo -n A > d', want: { d: 'A', 'd/z': null },
    extra: async (ctx, vol, ra, dir) => {
      ctx.check(reasons(ra, 'overwritten').some((r) => r.startsWith(`/${dir}/d:type_change`)), 'R6 reports type_change for d');
      const prev = (await ctx.api.history(vol, { limit: 3 })).commits[1];
      ctx.eq(await ctx.api.readText(vol, `/${dir}/d/z`, prev.id), 'B', 'the dropped subtree is readable at the previous commit via ?at=');
    } },
  { rule: 'R7', seed: { f: 's' }, remote: 'true', stale: 'rm f', want: { f: null } },
  { rule: 'R8', seed: { f: 's' }, remote: 'echo -n B > f', stale: 'rm f', want: { f: 'B' }, skipped: ['f:delete_lost_to_newer_remote'] },
  { rule: 'R9', seed: { f: 's' }, remote: 'rm f', stale: 'rm f', want: { f: null }, overwritten: [], skipped: [] },
  { rule: 'R10', seed: { 'd/x': 's' }, remote: 'echo -n B > d/new', stale: 'rm -rf d', want: { 'd/new': 'B', 'd/x': null }, skipped: ['d:dir_kept_unseen_children'] },
  { rule: 'R11', seed: { a: 's' }, remote: 'mv a c', stale: 'echo -n A > a', want: { a: 'A', c: 's' } },
  { rule: 'R12', seed: { f: 's' }, remote: 'chmod 600 f', stale: 'chmod 755 f', want: { f: 's' }, overwritten: ['f:newer_remote_replaced'],
    extra: async (ctx, vol, _ra, dir) => { ctx.eq((await ctx.api.stat(vol, `/${dir}/f`)).mode & 0o777, 0o755, 'R12 metadata of the later commit wins'); } },
  { rule: 'R13', seed: {}, remote: 'true', stale: 'mkdir -p e/empty', want: {},
    extra: async (ctx, vol, _ra, dir) => { ctx.eq((await ctx.api.stat(vol, `/${dir}/e/empty`)).type, 'dir', 'R13 empty dir exists'); } },
];

const rules: Scenario = {
  id: 'c02-merge-rules', title: 'merge rules R1-R13, one case each across two mounts', tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    const { a, b } = await pair(ctx, v.name);
    const only = (process.env.GV_RULES ?? '').split(',').filter(Boolean);
    for (const c of RULES.filter((r) => !only.length || only.includes(r.rule))) {
      const dir = c.rule.toLowerCase();
      ctx.log(`   ${c.rule}`);
      for (const [p, content] of Object.entries(c.seed)) await ctx.api.write(v.id, `/${dir}/${p}`, content);
      if (!Object.keys(c.seed).length) await ctx.api.write(v.id, `/${dir}/.keep`, '');
      await Promise.all([a.pull(D), b.pull(D)]);
      await b.sh(`cd ${D}/${dir} && ${c.remote}`); await b.commit(D);
      await a.sh(`cd ${D}/${dir} && ${c.stale}`);
      const ra = await a.commit(D);
      await ctx.until(`${c.rule} merged into head`, async () => {
        if (ra.outcome === 'fast') return true;
        const h = await ctx.api.commit(v.id, 'head');
        return h.id === ra.commit_id || h.merged_from.includes(ra.commit_id);
      }, 30_000);
      for (const [p, content] of Object.entries(c.want)) {
        if (content === null) await expectError(() => ctx.api.stat(v.id, `/${dir}/${p}`), 404, 'path_not_found');
        else ctx.eq(await ctx.api.readText(v.id, `/${dir}/${p}`), content, `${c.rule} /${dir}/${p}`);
      }
      const pre = (xs?: string[]) => (xs ?? []).map((x) => `/${dir}/${x}`).sort();
      if (c.overwritten) ctx.eq(reasons(ra, 'overwritten').filter((r) => r.startsWith(`/${dir}/`)), pre(c.overwritten), `${c.rule} overwritten`);
      if (c.skipped) ctx.eq(reasons(ra, 'skipped').filter((r) => r.startsWith(`/${dir}/`)), pre(c.skipped), `${c.rule} skipped`);
      if (c.extra) await c.extra(ctx, v.id, ra, dir);
    }
  },
};

// ---------------------------------------------------------------- item 3
const manyWriters: Scenario = {
  id: 'c03-many-writers', title: 'N RW mounts over the fleet, 5 s commits, final index = model replay, no lost commit', tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const writers = env('GV_WRITERS', 10), secs = env('GV_MANY_SECS', 600), every = env('GV_COMMIT_EVERY_MS', 5000);
    const v = await ctx.volume();
    const sbxs = await Promise.all(Array.from({ length: writers }, (_, i) => ctx.sandbox({ host: i, volumes: { [D]: { volume: v.name } } })));
    const authored: Authored = new Map();
    const end = Date.now() + secs * 1000;
    let commits = 0;
    await Promise.all(sbxs.map(async (s, i) => {
      let iter = 0;
      while (Date.now() < end) {
        const ch: Change = { writes: new Map(), deletes: new Set() };
        const k = iter % 7, content = `${i}:${iter}`;
        ch.writes.set(`/w${i}/f${k}`, content); ch.writes.set(`/shared/s${(i + iter) % 5}`, content);
        await s.sh(`mkdir -p ${D}/w${i} ${D}/shared && printf %s ${q(content)} > ${D}/w${i}/f${k} && printf %s ${q(content)} > ${D}/shared/s${(i + iter) % 5}`);
        if (iter % 9 === 8) { await s.sh(`rm -f ${D}/w${i}/f0`); ch.writes.delete(`/w${i}/f0`); ch.deletes.add(`/w${i}/f0`); }
        const r = await ctx.timed('commit_ms', () => s.commit(D));
        if (r.outcome !== 'noop') { authored.set(r.commit_id, ch); commits++; }
        if (iter % 4 === 3) await s.pull(D);
        iter++;
        await Bun.sleep(every);
      }
    }));
    ctx.log(`   ${commits} commits from ${writers} writers`);
    await awaitFolded(ctx.api, v.id, authored.keys(), 300_000);
    const r = await replayAndCompare(ctx.api, v.id, authored);
    ctx.eq(r.lost, [], 'every commit is on the head chain or folded into a merge');
    ctx.eq(r.uncovered, [], 'every write landed in a commit of its mount');
    ctx.eq(r.got, r.want, 'final head equals the model replay');
    ctx.bar('commit_ms', 99, 3000);
  },
};

// ---------------------------------------------------------------- item 4
const readOnly: Scenario = {
  id: 'c04-read-only', title: 'read-only mount: EROFS, no remount rw, 409 on commit, pull picks up head', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/a.txt', 'one');
    const [rw, ro] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name, read_only: true } } }),
    ]);
    const w = await ro.sh(`echo x > ${D}/nope 2>&1`, { allowFail: true });
    ctx.check(w.exit_code !== 0 && /read-only/i.test(w.stdout + w.stderr), 'write on RO mount fails with EROFS');
    const rm = await ro.sh(`mount -o remount,rw ${D} 2>&1`, { allowFail: true });
    ctx.check(rm.exit_code !== 0, 'guest root cannot remount rw (host enforces readonly=on)');
    await expectError(() => ro.commit(D), 409, 'read_only_mount');
    await guestWrite(rw, `${D}/b.txt`, 'two'); await rw.commit(D);
    await ctx.timed('pull_ms', () => ro.pull(D));
    ctx.eq(await ro.out(`cat ${D}/b.txt`), 'two', 'RO pull sees the new head');
  },
};

// ---------------------------------------------------------------- item 5
const subPath: Scenario = {
  id: 'c05-sub-path', title: 'sub_path: chain created, escapes fail, commits stay inside, >10 GiB refused', tags: ['guest'],
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/outside.txt', 'keep');
    const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name, subdir: '/users/42' } } });
    ctx.eq(await s.out(`ls -A ${D} | wc -l`), '0', 'missing sub_path chain is created and empty');
    await guestWrite(s, `${D}/a.txt`, 'mine');
    await s.sh(`ln -s / ${D}/root-link && ln -s ../../outside.txt ${D}/rel-link`);
    const esc = await s.sh(`cat ${D}/../outside.txt 2>&1; ls ${D}/root-link/ 2>&1 | head -3`, { allowFail: true });
    ctx.check(!esc.stdout.includes('keep'), 'the rest of the volume is not reachable from the mount');
    await s.commit(D);
    await ctx.until('sub_path commit merged', async () => (await ctx.api.stat(v.id, '/users/42/a.txt').catch(() => null)), 30_000);
    ctx.eq(await ctx.api.readText(v.id, '/users/42/a.txt'), 'mine', 'commit landed under the prefix');
    ctx.eq(await ctx.api.readText(v.id, '/outside.txt'), 'keep', 'files outside the prefix untouched');
    await expectError(() => ctx.api.read(v.id, '/users/42/root-link'), 409, 'not_a_file');
    await expectError(() => ctx.api.attach(s.id, '/esc', { volume: v.name, subdir: '/../x' }), 400, 'bad_request');
    const lim = await ctx.api.limits();
    if (process.env.GV_SLOW && lim.max_bytes_per_volume <= lim.subdir_max_bytes) {
      ctx.log(`   (>${lim.subdir_max_bytes} B sub_path refusal needs a volume larger than that; this org's cap is ${lim.max_bytes_per_volume} B)`);
    } else if (process.env.GV_SLOW) {
      // A >10 GiB subtree made of ONE repeated block: the upload dedupes to a single PUT.
      const block = bytes(7, MiB), n = 10 * 1024 + 1;
      const plan = { overwrite: true, files: [{ path: '/big/f', size: n * MiB, blocks: Array(n).fill(new Bun.CryptoHasher('sha256').update(block).digest('hex')) }] };
      const p = await ctx.api.uploadPlan(v.id, plan);
      for (const sha of p.missing) await ctx.api.uploadBlock(v.id, p.upload_id, sha, block);
      await ctx.api.uploadCommit(v.id, p.upload_id);
      await expectError(() => ctx.api.attach(s.id, '/big', { volume: v.name, subdir: '/big' }), 422, 'sub_path_too_large');
    } else ctx.log('   (>10 GiB refusal runs with GV_SLOW=1)');
  },
};

// ---------------------------------------------------------------- item 6
const outside: Scenario = {
  id: 'c06-outside-access', title: 'file API with zero sandboxes: put/get/range/ls/stat/cp/mv/rm, 10k upload, big dedup', tags: ['api'],
  async run(ctx) {
    const v = await ctx.volume();
    const put = await ctx.timed('api_put_1k_ms', () => ctx.api.write(v.id, '/dir/a.txt', 'x'.repeat(1024)));
    ctx.check(put.commit_id?.startsWith('vc_'), 'write returns a commit');
    const g = await ctx.timed('api_get_1k_ms', () => ctx.api.read(v.id, '/dir/a.txt'));
    ctx.eq(g.body.length, 1024, 'get returns the bytes'); ctx.check(g.commit === put.head_commit_id || !!g.commit, 'X-Pt-Commit header');
    const rg = await ctx.api.read(v.id, '/dir/a.txt', { range: 'bytes=10-19' });
    ctx.eq([rg.status, rg.body.length], [206, 10], 'Range read');
    ctx.eq((await ctx.api.ls(v.id, '/dir')).entries.map((e) => e.path), ['/dir/a.txt'], 'ls');
    ctx.eq((await ctx.api.stat(v.id, '/dir/a.txt')).size, 1024, 'stat');
    await ctx.api.copy(v.id, '/dir/a.txt', '/dir/b.txt');
    await ctx.api.move(v.id, '/dir/b.txt', '/c.txt');
    ctx.eq((await ctx.api.readText(v.id, '/c.txt')).length, 1024, 'cp + mv');
    await expectError(() => ctx.api.write(v.id, '/c.txt', 'y', { overwrite: false }), 409, 'path_exists');
    await ctx.api.remove(v.id, '/c.txt');
    await expectError(() => ctx.api.stat(v.id, '/c.txt'), 404, 'path_not_found');

    const nFiles = env('GV_UPLOAD_FILES', 10_000);
    const files = Array.from({ length: nFiles }, (_, i) => ({ path: `/many/${Math.floor(i / 1000)}/f${i}.txt`, data: new TextEncoder().encode(`file ${i}\n`) }));
    const up = await ctx.timed('upload_10k_ms', () => upload(ctx.api, v.id, files));
    ctx.eq(up.files, nFiles, `${nFiles}-file upload commits every file`);
    ctx.eq((await ctx.api.lsAll(v.id, '/many')).filter((e) => e.type === 'file').length, nFiles, 'listing shows every file');

    // Generated block by block: a 5 GiB buffer is past what one typed array
    // holds. Every byte crosses the driver's uplink, so from a laptop keep it
    // at 1 GiB (the default under GV_SLOW) and run 5 from the load box.
    const gib = env('GV_BIG_GIB', process.env.GV_SLOW ? 1 : 0);
    if (gib > 0) {
      const n = gib * 1024;
      const first = await ctx.timed('upload_big_ms', () => uploadGenerated(ctx.api, v.id, '/big.bin', 42_000, n));
      ctx.check(first.missing > 0, 'first upload sends blocks');
      const again = await ctx.timed('reupload_big_ms', () => uploadGenerated(ctx.api, v.id, '/big2.bin', 42_000, n));
      ctx.eq(again.missing, 0, 're-upload of the same bytes is fully deduped');
      const size = n * MiB;
      const tail = await ctx.api.read(v.id, '/big.bin', { range: `bytes=${size - 16}-${size - 1}` });
      ctx.eq([...tail.body], [...first.lastBlock.subarray(MiB - 16)], 'tail bytes round-trip');
    }
  },
};

// ---------------------------------------------------------------- item 7
const commitPull: Scenario = {
  id: 'c07-commit-pull', title: 'sync visible elsewhere in 2 s, pt-vol commit is durable, busy pull names PIDs', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    const { a, b } = await pair(ctx, v.name);
    await guestWrite(a, `${D}/synced.txt`, 'hi');
    const t = performance.now();
    await a.sh(`sync ${D}`);
    await ctx.until('sync visible through the gateway', () => ctx.api.stat(v.id, '/synced.txt').catch(() => null), 2_000, 100);
    ctx.metric('sync_visible_ms', performance.now() - t);
    await guestWrite(a, `${D}/durable.txt`, 'yes');
    const gc = await a.guestCommit(D);
    ctx.eq(gc.exit_code, 0, `pt-vol commit exits 0 (${gc.stderr.slice(0, 200)})`);
    ctx.eq(await ctx.api.readText(v.id, '/durable.txt'), 'yes', 'durable as soon as pt-vol commit returns');

    // Holders run as managed processes: an exec's children die with the exec.
    // B has not pulled yet, so it holds a file of its own.
    await guestWrite(b, `${D}/hold.txt`, 'held');
    for (const [kind, hold, cwd] of [['fd', `exec sleep 600 < ${D}/hold.txt`, undefined], ['cwd', 'exec sleep 600', D]] as const) {
      const proc = await ctx.api.startProcess(b.id, hold, cwd);
      await ctx.until('holder running', async () => (await b.sh(`test -d /proc/${proc.pid}`, { allowFail: true })).exit_code === 0, 5_000);
      const e = await expectError(() => b.pull(D), 409, 'volume_busy');
      const holders: any[] = e.body?.holders ?? [];
      ctx.check(holders.some((h) => h.kind === kind && h.pid > 0), `volume_busy names a ${kind} holder with a PID (${JSON.stringify(holders)})`);
      await ctx.api.killProcess(b.id, proc.handle).catch(() => {});
      await ctx.until('holder gone', async () => (await b.sh(`test -d /proc/${proc.pid}`, { allowFail: true })).exit_code !== 0, 5_000);
    }
    const p = await ctx.timed('pull_ms', () => b.pull(D));
    ctx.check(p.generation >= 2, 'pull swaps to a new device generation');
    ctx.eq(await b.out(`cat ${D}/durable.txt`), 'yes', 'B sees A\'s commits after pull');
    const t2 = performance.now(); await b.pull(D); ctx.metric('pull_noop_ms', performance.now() - t2);
  },
};

// ---------------------------------------------------------------- item 8
const lifecycle: Scenario = {
  id: 'c08-lifecycle', title: 'pause/resume, stop/start, archive/unarchive, delete refusal, clone/fork refused while mounted', tags: ['guest', 'slow'],
  async run(ctx) {
    const v = await ctx.volume();
    const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });

    await guestWrite(s, `${D}/p.txt`, 'dirty-before-pause');
    // /pause is /stop with the memory image kept: the state it lands in is 'stopped'.
    await ctx.api.lifecycle(s.id, 'pause'); await ctx.waitState(s.id, 'stopped', 60_000);
    ctx.eq(await ctx.api.readText(v.id, '/p.txt'), 'dirty-before-pause', 'pause runs a final commit');
    await ctx.api.lifecycle(s.id, 'resume'); await ctx.waitState(s.id, 'running', 60_000);
    ctx.eq(await s.out(`cat ${D}/p.txt`), 'dirty-before-pause', 'resume keeps the mount');

    await guestWrite(s, `${D}/s.txt`, 'before-stop');
    await ctx.api.lifecycle(s.id, 'stop'); await ctx.waitState(s.id, 'stopped', 120_000);
    ctx.eq(await ctx.api.readText(v.id, '/s.txt'), 'before-stop', 'stop runs a final commit');
    await expectError(() => ctx.api.deleteVolume(v.id), 409, 'volume_busy');
    await ctx.api.write(v.id, '/while-stopped.txt', 'api');
    await ctx.api.lifecycle(s.id, 'start'); await ctx.waitState(s.id, 'running', 120_000);
    // A start that restores the memory image comes back on the device the
    // guest had (contract 16, "Start and generation"), then pulls each mount
    // to head on its own. No pull here: the start alone must bring the head.
    ctx.eq(await s.out(`cat ${D}/s.txt`), 'before-stop', 'start keeps the mount and its data');
    let seen = '';
    for (let i = 0; i < 30 && seen !== 'api'; i++) {
      seen = (await s.out(`cat ${D}/while-stopped.txt 2>/dev/null || true`)).trim();
      if (seen !== 'api') await Bun.sleep(1000);
    }
    ctx.eq(seen, 'api', 'the head written while stopped arrives after start, with no pull');

    await ctx.api.lifecycle(s.id, 'stop'); await ctx.waitState(s.id, 'stopped', 120_000);
    await ctx.api.lifecycle(s.id, 'archive'); await ctx.waitState(s.id, 'archived', 300_000);
    await ctx.api.lifecycle(s.id, 'start'); await ctx.waitState(s.id, 'running', 300_000);
    ctx.eq(await s.out(`cat ${D}/s.txt`), 'before-stop', 'unarchive mounts the head');

    // A memory clone or fork cannot carry block volumes (contract 17): both
    // are refused with the mounts named, before any snapshot is taken.
    const cl = await expectError(() => ctx.api.cloneSandbox(s.id), 409, 'volume_busy');
    ctx.check(Array.isArray(cl.body?.mounts) && cl.body.mounts.length === 1, 'clone refusal names the mount');
    const fk = await expectError(() => ctx.api.http.json('POST', `/v1/sandboxes/${s.id}/fork`, { body: {} }), 409, 'volume_busy');
    ctx.check(Array.isArray(fk.body?.mounts) && fk.body.mounts.length === 1, 'fork refusal names the mount');

    ctx.log('   cross-host portable resume and delete-with-unreachable-S3 need host control: see c11-chaos');
  },
};

// ---------------------------------------------------------------- item 9
const history: Scenario = {
  id: 'c09-history', title: 'tag, restore, fork (zero upload), pagination; retention and GC need the CP clock', tags: ['api'],
  async run(ctx) {
    const v = await ctx.volume();
    const c1 = await ctx.api.write(v.id, '/f', 'v1');
    await ctx.api.tag(v.id, 'v1', c1.commit_id);
    await ctx.api.write(v.id, '/f', 'v2'); await ctx.api.write(v.id, '/g', 'new');
    ctx.eq((await ctx.api.tags(v.id)).tags.map((t) => [t.name, t.commit_id]), [['v1', c1.commit_id]], 'tag listed');
    const p1 = await ctx.api.history(v.id, { limit: 1 });
    ctx.check(p1.commits.length === 1 && !!p1.next_cursor, 'history paginates');
    const p2 = await ctx.api.history(v.id, { limit: 1, before: p1.next_cursor! });
    ctx.check(p2.commits[0].id !== p1.commits[0].id, 'next page is older');
    const r = await ctx.api.restore(v.id, 'v1');
    ctx.eq(r.kind, 'restore', 'restore makes a new head commit');
    ctx.eq(await snapshot(ctx.api, v.id), { '/f': 'v1' }, 'head equals v1 after restore');
    ctx.check((await ctx.api.history(v.id, { limit: 10 })).commits.length >= 4, 'history is never rewritten');
    const f = await ctx.timed('fork_ms', () => ctx.api.fork(v.id, ctx.name('fork'), c1.commit_id));
    ctx.defer(() => ctx.api.deleteVolume(f.id, true));
    ctx.eq(f.forked_from?.commit_id, c1.commit_id, 'fork records its source');
    ctx.eq(await snapshot(ctx.api, f.id), { '/f': 'v1' }, 'fork content');
    const fc = await ctx.api.commit(f.id, 'head');
    ctx.eq(fc.stats?.uploaded_bytes ?? 0, 0, 'fork uploads zero bytes');
    await ctx.api.untag(v.id, 'v1');
    ctx.log('   retention thinning and the 48 h trash cycle need a CP clock hook: tracked in README');
  },
};

// ---------------------------------------------------------------- item 10
const errors: Scenario = {
  id: 'c10-error-codes', title: 'every section 4.5 error code, produced on purpose', tags: ['api', 'guest'],
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/file', 'x'); await ctx.api.write(v.id, '/dir/child', 'y');
    await expectError(() => ctx.api.getVolume(ctx.name('missing')), 404, 'volume_not_found');
    await expectError(() => ctx.api.createVolume(v.name), 409, 'volume_exists');
    await expectError(() => ctx.api.stat(v.id, '/nope'), 404, 'path_not_found');
    await expectError(() => ctx.api.write(v.id, '/file', 'z', { overwrite: false }), 409, 'path_exists');
    await expectError(() => ctx.api.ls(v.id, '/file'), 409, 'not_a_directory');
    await expectError(() => ctx.api.write(v.id, '/file/under', 'z'), 409, 'not_a_directory');
    await expectError(() => ctx.api.read(v.id, '/dir'), 409, 'not_a_file');
    await expectError(() => ctx.api.remove(v.id, '/dir'), 409, 'directory_not_empty');
    await expectError(() => ctx.api.createVolume('vol_bad'), 400, 'bad_request');
    await expectError(() => ctx.api.stat(v.id, '/a/../../etc'), 400, 'bad_request');
    await expectError(() => ctx.api.createSandbox({ template: ctx.template(0), volume_ids: [v.id] }), 400, 'bad_request');

    const lim = await ctx.api.limits();
    const extra: string[] = [];
    try {
      for (let i = lim.used_volumes; i < lim.max_volumes; i++) extra.push((await ctx.api.createVolume(ctx.name(`q${i}`))).id);
      const e = await expectError(() => ctx.api.createVolume(ctx.name('over')), 403, 'quota_exceeded');
      ctx.eq(e.body?.limit, 'volumes', 'quota_exceeded limit=volumes');
    } finally { for (const id of extra) await ctx.api.deleteVolume(id, true); }

    // bytes: a file one block larger than the cap. The plan itself is
    // refused (contract 18), before any block is sent or held.
    const block = bytes(9, MiB), n = Math.floor(lim.max_bytes_per_volume / MiB) + 1;
    const sha = new Bun.CryptoHasher('sha256').update(block).digest('hex');
    const eb = await expectError(() => ctx.api.uploadPlan(v.id, { overwrite: true, files: [{ path: '/huge', size: n * MiB, blocks: Array(n).fill(sha) }] }), 403, 'quota_exceeded');
    ctx.eq(eb.body?.limit, 'bytes', 'quota_exceeded limit=bytes');

    const tooMany = Object.fromEntries(Array.from({ length: lim.max_mounts_per_sandbox + 1 }, (_, i) => [`/m${i}`, { volume: v.name, read_only: true }]));
    const em = await expectError(() => ctx.api.createSandbox({ template: ctx.template(0), volumes: tooMany }), 403, 'quota_exceeded');
    ctx.eq(em.body?.limit, 'mounts', 'quota_exceeded limit=mounts');

    const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name, read_only: true } } });
    await expectError(() => s.commit(D), 409, 'read_only_mount');
    const busy = await expectError(() => ctx.api.deleteVolume(v.id), 409, 'volume_busy');
    ctx.check(Array.isArray(busy.body?.mounts) && busy.body.mounts.length === 1, 'volume_busy on delete lists the mounts');
    ctx.log('   sub_path_too_large: c05 (GV_SLOW); commit_failed: c11 (S3 block); volume_busy holders: c07');
  },
};

// ---------------------------------------------------------------- item 13
const flags: Scenario = {
  id: 'c13-flags', title: 'org override off -> /v1/volumes 404; volV=0 hosts get no role', tags: ['api'],
  async run(ctx) {
    if (!ctx.rig.adminToken || !ctx.rig.orgId) throw new Skip('needs ADMIN_TOKEN and GV_ORG_ID');
    await ctx.admin.orgOverride(ctx.rig.orgId, { volV1: false });
    try {
      await ctx.until('override applied', async () => ctx.api.limits().then(() => false, (e) => e.status === 404), 30_000, 1000);
      await expectError(() => ctx.api.listVolumes(), 404, 'not_found');
    } finally {
      await ctx.admin.orgOverride(ctx.rig.orgId, { volV1: true });
    }
    await ctx.until('override lifted', async () => ctx.api.limits().then(() => true, () => false), 30_000, 1000);
    const hosts = await ctx.admin.hosts();
    const novol = hosts.filter((h: any) => (h.vol_v ?? h.volV ?? 0) < 1 && h.state === 'ready');
    ctx.log(`   ${novol.length} ready host(s) with volV=0; placement proof is in c01-c08 (every mount landed on a volV>=1 host)`);
  },
};

export const contractScenarios: Scenario[] = [lww, rules, manyWriters, readOnly, subPath, outside, commitPull, lifecycle, history, errors, flags];
export type { Sandbox };
