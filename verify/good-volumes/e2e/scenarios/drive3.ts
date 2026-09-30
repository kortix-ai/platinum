// Drive mode under load: a sync too big for one pass, a sandbox stopped in
// the middle of one, two writers racing on one file, and the metadata a
// synced copy keeps. Named after the prod bug each one pins.
import { type Sandbox, type Scenario } from '../lib/harness';
import { guestWrite } from '../lib/util';
import { tortureScenarios } from './torture';

const D = '/d';
const cat = (s: Sandbox, p: string) => s.out(`cat ${p} 2>/dev/null || true`);
const count = async (s: Sandbox, findArgs: string) => Number(await s.out(`find ${D} ${findArgs} 2>/dev/null | wc -l`));
const TMP = `-name '.pt-repl*'`;
const CONFLICT = `-name '*(conflict *'`;

/** Head's paths that are a conflict copy or a sync temp file. */
async function headLeftovers(ctx: any, vol: string, dir = '/') {
  const all = await ctx.api.lsAll(vol, dir);
  return all.map((e: any) => e.path as string).filter((p: string) => p.includes('(conflict ') || p.split('/').pop()!.startsWith('.pt-repl'));
}

const bigSync: Scenario = {
  id: 'd10-drive-big-sync', title: 'drive mode: a 25k-file tree reaches a second mount whole, even with the sync cut short, leaving no temp files and no conflict copies', tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const N = Number(process.env.GV_BIG_SYNC_FILES ?? 25_000);
    const v = await ctx.volume('d10', 'drive');
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    await a.sh(`mkdir -p ${D}/many && cd ${D}/many && i=0; while [ $i -lt ${N} ]; do echo "module $i" > f$i.js; i=$((i+1)); done; sync`, { timeoutMs: 120_000 });
    const t0 = performance.now();
    const files = () => count(b, `-path '${D}/many/f*.js' -type f ! -name '*(conflict *'`);
    // Cut the sync short the way a timeout or a stop does: pause B once part
    // of the tree is in. What it applied must stay head's copies.
    const part = await ctx.until('B is part way through the tree', async () => { const n = await files(); return n >= N / 10 && n < N ? n : n >= N ? -1 : 0; }, 5 * 60_000, 250).catch(() => 0);
    ctx.log(`   paused B with ${part === -1 ? 'all' : part} of ${N} files in`);
    await ctx.api.lifecycle(b.id, 'pause'); await ctx.waitState(b.id, 'stopped', 120_000);
    await ctx.api.lifecycle(b.id, 'resume'); await ctx.waitState(b.id, 'running', 120_000);
    let last = '';
    await ctx.until(`B holds all ${N} files`, async () => {
      const [n, tmps] = await Promise.all([files(), count(b, TMP)]);
      last = `files=${n} tmp=${tmps}`;
      return n === N && tmps === 0;
    }, 10 * 60_000, 5000).catch((e) => { throw new Error(`${e.message} (last: ${last})`); });
    ctx.metric('big_sync_ms', performance.now() - t0);
    ctx.log(`   ${N} files on B after ${((performance.now() - t0) / 1000).toFixed(0)} s`);
    // Applied files re-committed as B's own each came back as a conflict
    // copy on every mount.
    await Bun.sleep(30_000);
    ctx.eq(await count(b, CONFLICT), 0, 'no conflict copies on B');
    ctx.eq(await count(a, CONFLICT), 0, 'no conflict copies on A');
    ctx.eq(await count(b, TMP), 0, 'no sync temp files left on B');
    ctx.eq(await headLeftovers(ctx, v.id), [], 'head holds no conflict copy and no temp file');
    ctx.eq(await b.out(`cat ${D}/many/f${N - 1}.js`), `module ${N - 1}`, 'the last file has its content');
  },
};

/** B stops (pause or stop) while it may be copying a big file in. */
async function stopMidSync(ctx: any, a: Sandbox, b: Sandbox, vol: string, tag: string, op: 'pause' | 'stop') {
  const back = op === 'pause' ? 'resume' : 'start';
  const want = await a.out(`head -c 512M /dev/urandom > ${D}/${tag}.bin && sync && sha256sum ${D}/${tag}.bin | cut -c1-64`, );
  await ctx.until('head has the file', async () => (await ctx.api.stat(vol, `/${tag}.bin`).catch(() => null))?.size === 512 << 20, 120_000, 200);
  const seen = await ctx.until('B is copying it in', async () => (await count(b, TMP)) > 0, 20_000, 50).catch(() => false);
  ctx.log(`   ${op}: B was ${seen ? 'mid-copy' : 'not seen copying'}`);
  await ctx.api.lifecycle(b.id, op); await ctx.waitState(b.id, 'stopped', 120_000);
  await ctx.api.lifecycle(b.id, back); await ctx.waitState(b.id, 'running', 120_000);
  await ctx.until(`B has ${tag}.bin after ${back}`, async () => (await b.out(`sha256sum ${D}/${tag}.bin 2>/dev/null | cut -c1-64`)) === want, 120_000, 1000);
  await a.sh(`rm -f ${D}/${tag}.bin && sync`);
}

/** A changes files while B is stopped; B's resume pulls and syncs at once. */
async function changedWhileStopped(ctx: any, a: Sandbox, b: Sandbox, round: number, op: 'pause' | 'stop') {
  const back = op === 'pause' ? 'resume' : 'start';
  await ctx.api.lifecycle(b.id, op); await ctx.waitState(b.id, 'stopped', 120_000);
  await a.sh(`cd ${D} && echo "y ${round}" > y.txt && echo "z ${round}" > z${round}.txt && rm -f z${round - 1}.txt && head -c 32M /dev/urandom > big${round}.bin && sync`);
  const want = await a.out(`cd ${D} && sha256sum y.txt z${round}.txt big${round}.bin | cut -c1-64 | tr '\\n' ' '`);
  await ctx.until('head has A\'s changes', async () => (await ctx.api.stat(ctx.volId, `/big${round}.bin`).catch(() => null))?.size === 32 << 20, 60_000, 200);
  await ctx.api.lifecycle(b.id, back); await ctx.waitState(b.id, 'running', 120_000);
  await ctx.until(`B has round ${round} after ${back}`, async () => (await b.out(`cd ${D} && sha256sum y.txt z${round}.txt big${round}.bin 2>/dev/null | cut -c1-64 | tr '\\n' ' '`)) === want, 60_000, 500);
}

const stopMid: Scenario = {
  id: 'd11-drive-stop-mid-sync', title: 'drive mode: a sandbox stopped or paused around a sync makes no conflict copy of a file it never wrote', tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('d11', 'drive');
    (ctx as any).volId = v.id;
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    // The resume pulls the mount to head while the control plane's sync of
    // the same mount runs: A's files arrived as B's own conflict copies.
    for (let r = 1; r <= 4; r++) await changedWhileStopped(ctx, a, b, r, r % 2 ? 'pause' : 'stop');
    await stopMidSync(ctx, a, b, v.id, 'ss-pause', 'pause');
    await stopMidSync(ctx, a, b, v.id, 'ss-stop', 'stop');
    await Bun.sleep(20_000);
    ctx.eq(await b.out(`find ${D} ${CONFLICT} | sort`), '', 'B made no conflict copy of a file it never wrote');
    ctx.eq(await a.out(`find ${D} ${CONFLICT} | sort`), '', 'none reached A either');
    ctx.eq(await count(b, TMP), 0, 'no sync temp file left on B');
    ctx.eq(await headLeftovers(ctx, v.id), [], 'head holds no conflict copy and no temp file');
  },
};

const oneCopy: Scenario = {
  id: 'd12-drive-one-conflict-copy', title: 'drive mode: a write that loses a race to another host is kept exactly once', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('d12', 'drive');
    const [c, d] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    // D writes the same file 1-3 s after C: the window where D's sync is
    // bringing C's version in while D's own write lands. D also appends to
    // a log of its own, so a commit of D's is often in flight when its sync
    // takes the commit hold.
    await ctx.api.startProcess(d.id, `end=$(( $(date +%s) + 90 )); while [ $(date +%s) -lt $end ]; do date +%s%N >> ${D}/noise-d.log; sync; sleep 0.2; done`);
    const gaps = [0.5, 1, 1.5, 2, 2.5, 3, 1, 2, 3, 1.5];
    for (const [i, gap] of gaps.entries()) {
      const f = `lww${i}.txt`;
      const t0 = Date.now();
      await c.sh(`echo first-C > ${D}/${f}; sync`);
      await Bun.sleep(Math.max(0, gap * 1000 - (Date.now() - t0)));
      await d.sh(`echo second-D > ${D}/${f}; sync`);
    }
    await Bun.sleep(20_000);
    const tree = (s: Sandbox) => s.out(`cd ${D} && for f in lww*; do printf '%s=%s\\n' "$f" "$(cat "$f")"; done | sort`);
    await ctx.until('both sandboxes converge', async () => (await tree(c)) === (await tree(d)), 60_000, 2000);
    const lines = (await tree(c)).split('\n').filter(Boolean);
    ctx.log(`   ${lines.join(' | ')}`);
    for (const i of gaps.keys()) {
      const mine = lines.filter((l) => l.startsWith(`lww${i}.txt=`) || l.startsWith(`lww${i} (conflict `));
      const copies = mine.filter((l) => l.includes('(conflict '));
      ctx.check(copies.length <= 1, `lww${i}: at most one conflict copy (${mine.join(', ')})`);
      ctx.eq(mine.filter((l) => l.endsWith('=second-D')).length, 1, `lww${i}: D's write is kept exactly once (${mine.join(', ')})`);
    }
  },
};

const metadata: Scenario = {
  id: 'd13-drive-sync-metadata', title: 'drive mode: a synced copy keeps its mtime and its holes', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('d13', 'drive');
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    await guestWrite(a, `${D}/old.txt`, 'old');
    await a.sh(`touch -m -d '2020-01-02 03:04:05.123456789 UTC' ${D}/old.txt && truncate -s 100M ${D}/sparse.bin && printf end >> ${D}/sparse.bin && sync`);
    const want = await a.out(`stat -c %y ${D}/old.txt`);
    await ctx.until('B has both files', async () => (await cat(b, `${D}/old.txt`)) === 'old' && (await b.out(`stat -c %s ${D}/sparse.bin 2>/dev/null || true`)) === String((100 << 20) + 3), 60_000, 1000);
    ctx.eq(await b.out(`stat -c %y ${D}/old.txt`), want, 'the copy keeps the mtime to the nanosecond');
    const blocks = Number(await b.out(`stat -c %b ${D}/sparse.bin`));
    if (await b.out('command -v fallocate || true')) ctx.check(blocks < 1024, `the copy of a sparse file stays sparse (${blocks} blocks)`);
    else ctx.log('   no fallocate in the guest: sparseness not checked');
  },
};

export const drive3Scenarios: Scenario[] = [bigSync, stopMid, oneCopy, metadata, ...tortureScenarios];
