// Drive-mode torture: many sandboxes on both hosts share one drive volume
// (read-write, read-only and a subdir mount) and run real workloads at once:
// file churn in each writer's own folder (editor saves, atomic replaces,
// renames, case-only renames, deep paths, symlinks, modes, empty files), hot
// files everyone rewrites, SQLite writers (WAL and rollback) with readers
// (one holding its connection), git repos with branches and rebases, a
// 20k-file tree and a large file. Then deliberate conflicts. The audit: every
// mount converges to the same tree, each writer's folder is exactly what it
// left, conflict copies hold only real versions, no .pt-repl temp is visible,
// databases pass integrity_check with every committed row, git fsck passes,
// and sync latency is measured.
//
//   GV_TT_SANDBOXES (8, >= 6)  GV_TT_SECS (240)  GV_TT_CONVERGE_MS (240000)
//   GV_TT_CHAOS=stop,pause,detach   API faults during the run; agent (SIGKILL the host agent on
//                                   every host), s3 (drop S3 egress on h1 for 30 s) and cp
//                                   (restart the rig CP on midday, GV_TT_CP_SSH) run over ssh
//   GV_TT_KEEP=1                    keep the sandboxes and volume for a look
//   GV_TT_BIG=0                     no 20k-file tree and no large file (steady-state latency)
//   GV_LAT_OUT=<file>               append every (file, receiver, ms) latency sample as JSON lines
//   GV_TT_GIT=<linux git binary>    shipped through the volume when the template has no git
//                                   (the guests have no network); without git the repos are skipped
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Skip, q, type Ctx, type Sandbox, type Scenario } from '../lib/harness';
import { hostctl } from '../lib/hostctl';

const TDIR = join(import.meta.dir, '..', 'torture');
const SCRIPTS = ['churn.py', 'manifest.py', 'lat.py', 'sql.py', 'git.sh'];
const N = Math.max(6, Number(process.env.GV_TT_SANDBOXES ?? 8));
const SECS = Number(process.env.GV_TT_SECS ?? 240);
const CONVERGE_MS = Number(process.env.GV_TT_CONVERGE_MS ?? 240_000);
const CHAOS = (process.env.GV_TT_CHAOS ?? '').split(',').filter(Boolean);
const KEEP = !!process.env.GV_TT_KEEP;
const BIG = process.env.GV_TT_BIG !== '0';
const SUB = '/sub-area';

type Kind = 'rw' | 'ro' | 'sub';
type Mnt = { s: Sandbox; kind: Kind; root: string; me: string };
type Tree = { n: number; digest: string; top: Record<string, string>; vdigest: string; vtop: Record<string, string>; repl: string[]; conflicts: string[] };

const py = (m: Mnt, args: string) => m.s.out(`python3 /opt/tt/${args}`);
const tree = async (m: Mnt, sub?: string): Promise<Tree> => JSON.parse(await m.s.out(`python3 /opt/tt/manifest.py tree ${m.root}${sub ? ` ${sub}` : ''}`));
const bg = (ctx: Ctx, m: Mnt, cmd: string) => ctx.api.startProcess(m.s.id, `${cmd} >>/tmp/tt-bg.log 2>&1`);
const exists = async (m: Mnt, p: string) => (await m.s.sh(`test -e ${q(p)}`, { allowFail: true })).exit_code === 0;

async function ship(m: Mnt) {
  const parts = SCRIPTS.map((n) => `echo ${Buffer.from(readFileSync(join(TDIR, n))).toString('base64')} | base64 -d > /opt/tt/${n}`);
  await m.s.sh(`mkdir -p /opt/tt && rm -f /tmp/tt* && ${parts.join(' && ')}`);
}

function quant(a: number[], p: number) {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : NaN;
}

/** Waits until every mount shows the same tree (the subdir mount: its folder).
 *  The read-only mount is compared by its view digest: a read-only view holds
 *  each WAL-mode SQLite database with the rollback journal's header (its
 *  readers cannot create the -wal and -shm), every other byte head's. */
async function converge(ctx: Ctx, ms: Mnt[], what: string, fails: string[]): Promise<Record<string, Tree>> {
  const t0 = performance.now();
  let last = '';
  for (;;) {
    const trees: Record<string, Tree> = {};
    await Promise.all(ms.map(async (m) => { trees[m.me] = await tree(m); }));
    // The reference is the tree most RW mounts agree on, not a fixed mount:
    // a mount still mid-sync (a big catch-up runs for minutes) would
    // otherwise make every other mount look wrong.
    const rws = ms.filter((m) => m.kind === 'rw');
    const votes = (m: Mnt) => rws.filter((x) => trees[x.me].digest === trees[m.me].digest).length;
    const ref = rws.reduce((a, b) => (votes(b) > votes(a) ? b : a));
    const refSub = await tree(ref, SUB);
    const diffs: string[] = [];
    for (const m of ms) {
      const want = m.kind === 'sub' ? refSub : trees[ref.me];
      const [d, top] = m.kind === 'ro' ? ['vdigest', 'vtop'] as const : ['digest', 'top'] as const;
      const got = trees[m.me];
      if (got[d] !== want[d]) {
        const tops = [...new Set([...Object.keys(want[top]), ...Object.keys(got[top])])]
          .filter((k) => want[top][k] !== got[top][k]);
        diffs.push(`${m.me}(${m.kind}@${m.s.host}) n=${trees[m.me].n}/${want.n} (ref ${ref.me}) differs in ${tops.slice(0, 6).join(',')}`);
      }
    }
    if (!diffs.length) {
      ctx.metric(`converge_${what}_ms`, performance.now() - t0);
      ctx.log(`   ${what}: converged in ${((performance.now() - t0) / 1000).toFixed(1)} s, ${trees[ref.me].n} entries`);
      return trees;
    }
    last = diffs.join('; ');
    if (performance.now() - t0 > CONVERGE_MS) {
      fails.push(`${what}: mounts did not converge in ${CONVERGE_MS} ms: ${last}`);
      ctx.log(`   FAIL ${what}: not converged: ${last}`);
      // Name the entries behind a small difference (a few files), to tell a
      // straggler from a stuck path.
      for (const m of ms.filter((x) => x.kind !== 'sub')) {
        const [d, tk] = m.kind === 'ro' ? ['vdigest', 'vtop'] as const : ['digest', 'top'] as const;
        if (trees[m.me][d] === trees[ref.me][d]) continue;
        const tops = Object.keys({ ...trees[ref.me][tk], ...trees[m.me][tk] }).filter((k) => trees[ref.me][tk][k] !== trees[m.me][tk][k]);
        if (Math.abs(trees[m.me].n - trees[ref.me].n) > 20 || tops.length > 2) continue;
        for (const top of tops) {
          const ls = async (x: Mnt) => new Set((await x.s.out(`cd ${x.root} && { find ${top} ! -type f -printf '%p %y %m %l\\n'; find ${top} -type f -printf '%p %m ' -exec sh -c 'md5sum < "$1" | cut -c1-12' _ {} \\; ; } 2>/dev/null | sort || true`)).split('\n').filter(Boolean));
          const [a, b] = await Promise.all([ls(ref), ls(m)]);
          ctx.log(`   ${m.me} vs ${ref.me} in ${top}: only here ${JSON.stringify([...b].filter((x) => !a.has(x)).slice(0, 10))}, only there ${JSON.stringify([...a].filter((x) => !b.has(x)).slice(0, 10))}`);
        }
      }
      return trees;
    }
    await Bun.sleep(3000);
  }
}

const torture: Scenario = {
  id: 'tt01-drive-torture',
  title: 'drive mode torture: 6-10 sandboxes on both hosts run real workloads on one volume, conflict on purpose, and converge with nothing lost',
  tags: ['multi-host', 'guest', 'slow', 'torture'], minHosts: 2,
  async run(ctx) {
    const fails: string[] = [];
    const must = (fn: () => void) => {
      try { fn(); } catch (e) { fails.push(String(e).slice(0, 600)); ctx.log(`   FAIL ${String(e).slice(0, 400)}`); }
    };
    const v = await ctx.volume('tt', 'drive');
    await ctx.api.write(v.id, `${SUB}/README`, 'subdir area');
    await ctx.api.write(v.id, '/README', 'torture');
    // Roles: N-2 whole-volume writers, one read-only mount, one subdir writer.
    const spec = (i: number): { kind: Kind; root: string; vol: any } =>
      i === N - 2 ? { kind: 'ro', root: '/ro', vol: { volume: v.name, read_only: true } }
        : i === N - 1 ? { kind: 'sub', root: '/s', vol: { volume: v.name, subdir: SUB } }
          : { kind: 'rw', root: '/d', vol: { volume: v.name } };
    const ms: Mnt[] = await Promise.all(Array.from({ length: N }, async (_, i) => {
      const sp = spec(i);
      const s = await ctx.sandbox({ host: i, cpu: 2, ramMb: 1024, keep: KEEP, volumes: { [sp.root]: sp.vol } });
      return { s, kind: sp.kind, root: sp.root, me: `${sp.kind}${i}` };
    }));
    await Promise.all(ms.map(ship));
    const tools = await ms[0].s.sh('python3 -c "import sqlite3"', { allowFail: true });
    if (tools.exit_code !== 0) throw new Skip('the template needs python3 with sqlite3');
    // git: the template's, or a binary shipped through the volume.
    let gitOk = (await ms[0].s.sh('command -v git', { allowFail: true })).exit_code === 0;
    const gitBin = process.env.GV_TT_GIT;
    if (!gitOk && gitBin && existsSync(gitBin)) {
      await ctx.api.write(v.id, '/.tools/git', readFileSync(gitBin), { mode: '755' });
      await ctx.until('the tool folder reached every whole-volume mount', async () =>
        (await Promise.all(ms.filter((m) => m.kind !== 'sub').map((m) => exists(m, `${m.root}/.tools/git`)))).every(Boolean), 120_000, 2000);
      await Promise.all(ms.filter((m) => m.kind !== 'sub').map((m) => m.s.sh(`mkdir -p /opt/tt/gitbin && cp ${m.root}/.tools/git /opt/tt/gitbin/git && chmod 755 /opt/tt/gitbin/git && ln -sf /opt/tt/gitbin/git /usr/local/bin/git && git --version`)));
      gitOk = true;
    }
    if (!gitOk) ctx.log('   no git in the guests (set GV_TT_GIT to a linux git binary): repos skipped');
    const rw = ms.filter((m) => m.kind === 'rw');
    const writers = ms.filter((m) => m.kind !== 'ro');
    ctx.log(`   volume ${v.id}; ${N} sandboxes: ${ms.map((m) => `${m.me}@${m.s.host}`).join(' ')}; ${SECS} s`);

    // ---- workloads
    const [w0, w1, w2, w3] = rw;
    const big = rw[rw.length - 1];
    await Promise.all([
      ...writers.map((m, i) => bg(ctx, m, `python3 /opt/tt/churn.py ${m.root} ${m.me} ${SECS} ${i + 1}`)),
      ...ms.map((m) => bg(ctx, m, `python3 /opt/tt/lat.py ${m.root} ${m.me} ${SECS} ${m === w0 || m === w1 ? 1 : 0}`)),
      bg(ctx, w0, `python3 /opt/tt/sql.py write /d/db/wal.db ${SECS} WAL`),
      bg(ctx, w1, `python3 /opt/tt/sql.py write /d/db/rb.db ${SECS} DELETE`),
      ...(gitOk ? [w2, w3].map((g) => bg(ctx, g, `env GIT_EXEC_PATH=/opt/tt/gitbin sh /opt/tt/git.sh /d/repo-${g.me} ${SECS} ${g.me}`)) : []),
    ]);
    // Readers start once the databases exist somewhere.
    await ctx.until('the databases exist', async () => (await exists(w0, '/d/db/wal.db')) && (await exists(w1, '/d/db/rb.db')), 60_000, 1000);
    const readers = ms.filter((m) => m !== w0 && m !== w1 && m.kind !== 'sub');
    await Promise.all(readers.flatMap((m, i) => [
      bg(ctx, m, `sh -c 'until [ -e ${m.root}/db/wal.db ]; do sleep 1; done; exec python3 /opt/tt/sql.py read ${m.root}/db/wal.db ${SECS - 20}${i === 0 ? ' hold' : ''}'`),
      bg(ctx, m, `sh -c 'until [ -e ${m.root}/db/rb.db ]; do sleep 1; done; exec python3 /opt/tt/sql.py read ${m.root}/db/rb.db ${SECS - 20}${i === 1 ? ' hold' : ''}'`),
    ]));
    // A 20k-file tree and a large file, then changed in place.
    if (BIG) await big.s.sh(`python3 -c "
import os
for d in range(200):
    p='/d/big/${big.me}/d%03d'%d; os.makedirs(p,exist_ok=True)
    for f in range(100): open(p+'/f%03d.txt'%f,'w').write('%d-%d\\n'%(d,f)*3)
"`, { timeoutMs: 300_000 });
    if (BIG) await w1.s.sh('mkdir -p /d/large && head -c 268435456 /dev/urandom > /d/large/blob.bin && sync', { timeoutMs: 300_000 });

    // ---- chaos during the run
    const victim = rw[rw.length - 2];
    const half = Math.max(30, SECS / 2) * 1000;
    const chaos = (async () => {
      await Bun.sleep(half / 2);
      if (CHAOS.includes('pause')) {
        ctx.log(`   chaos: pause ${victim.me} for 20 s`);
        await ctx.api.lifecycle(victim.s.id, 'pause'); await Bun.sleep(20_000);
        // A busy rig can refuse the resume for a while (503).
        await ctx.until('the paused sandbox resumes', async () => {
          try { await ctx.api.lifecycle(victim.s.id, 'resume'); return true; } catch (e) { if (String(e).includes('503')) return false; throw e; }
        }, 180_000, 5000);
        await ctx.waitState(victim.s.id, 'running', 120_000);
        await Bun.sleep(10_000); // a stop one second after a resume discards the RAM image (cold boot)
      }
      if (CHAOS.includes('stop')) {
        ctx.log(`   chaos: stop ${victim.me} for 30 s`);
        await ctx.api.lifecycle(victim.s.id, 'stop'); await Bun.sleep(30_000);
        // A busy rig host can refuse the start for a while (503 capacity).
        await ctx.until('the stopped sandbox starts', async () => {
          try { await ctx.api.lifecycle(victim.s.id, 'start'); return true; } catch (e) { if (String(e).includes('503')) return false; throw e; }
        }, 180_000, 5000);
        await ctx.waitState(victim.s.id, 'running', 180_000);
      }
      if (CHAOS.includes('agent')) {
        for (const h of ctx.rig.hosts) {
          ctx.log(`   chaos: SIGKILL the host agent on ${h.alias}`);
          await hostctl.killAgent(h.alias);
        }
      }
      if (CHAOS.includes('s3')) {
        ctx.log(`   chaos: S3 egress dropped on ${ctx.rig.hosts[0].alias} for 30 s`);
        await hostctl.blockS3(ctx.rig.hosts[0].alias, 30_000);
      }
      if (CHAOS.includes('cp')) {
        const target = process.env.GV_TT_CP_SSH ?? 'ubuntu@100.110.106.21';
        ctx.log(`   chaos: restart the control plane (${target})`);
        const r = Bun.spawnSync(['ssh', '-o', 'BatchMode=yes', target, 'sudo systemctl restart pt-rig-cp; for i in $(seq 1 60); do curl -sf localhost:3092/health >/dev/null && exit 0; sleep 1; done; exit 1']);
        if (r.exitCode !== 0) ctx.log(`   chaos: control plane restart: exit ${r.exitCode}`);
        // This side's path to it (a tunnel) may need a moment too.
        await ctx.until('the control plane answers again', async () => (await fetch(`${ctx.rig.cp}/health`).catch(() => null))?.ok, 120_000, 1000);
      }
      if (CHAOS.includes('detach')) {
        const ro = ms.find((m) => m.kind === 'ro')!;
        ctx.log(`   chaos: detach and reattach ${ro.me}'s read-only mount`);
        try {
          await ctx.api.detach(ro.s.id, ro.root, false);
          await Bun.sleep(10_000);
          await ctx.api.attach(ro.s.id, ro.root, { volume: v.name, read_only: true });
          await ctx.waitMount(ro.s.id, ro.root, "mounted", 60_000);
        } catch (e) { ctx.log(`   chaos: detach/reattach refused: ${String(e).slice(0, 200)}`); }
      }
    })();
    await Bun.sleep(half);
    if (BIG) {
      await big.s.sh(`mv /d/big/${big.me} /d/big/${big.me}-moved && find /d/big/${big.me}-moved -name 'f00*' -delete`, { timeoutMs: 300_000 });
      await w1.s.sh('dd if=/dev/urandom of=/d/large/blob.bin bs=1M seek=100 count=3 conv=notrunc 2>/dev/null && sync');
    }
    await chaos;
    const largeSha = BIG ? await w1.s.out('sha256sum /d/large/blob.bin | cut -c1-64') : '';

    // A sandbox the chaos left cold-booted (its RAM image discarded) lost its
    // workload and its in-memory model: it is reported, not audited.
    const lost = new Set<string>();
    const unfinished = async () => {
      const left = await Promise.all(writers.map(async (m) => {
        if (lost.has(m.me) || (await exists(m, '/tmp/tt.done'))) return '';
        if (m === victim && CHAOS.length && (await m.s.sh("pgrep -f 'python3 /opt/tt/[c]hurn.py'", { allowFail: true })).exit_code !== 0) {
          lost.add(m.me);
          ctx.log(`   ${m.me} lost its processes to the chaos (cold boot): left out of the model audit`);
          return '';
        }
        return m.me;
      }));
      const git = gitOk ? [(await exists(w2, '/tmp/tt-git.done')) ? '' : 'git2', (await exists(w3, '/tmp/tt-git.done')) ? '' : 'git3'] : [];
      const sql = [(await exists(w0, '/tmp/tt-sql-wal.db.done')) ? '' : 'wal', (await exists(w1, '/tmp/tt-sql-rb.db.done')) ? '' : 'rb'];
      // The readers too: one starts only once the database reached its mount
      // and runs SECS-20 from there, and while a WAL reader holds the
      // database open its mount keeps the -wal and -shm (and the sync keeps
      // the open database at the guest's version), so its tree differs.
      const rd = await Promise.all(readers.map(async (m) =>
        (await m.s.sh("pgrep -f 'python3 /opt/tt/[s]ql.py read'", { allowFail: true })).exit_code === 0 ? `sqlr-${m.me}` : ''));
      return [...left, ...git, ...sql, ...rd].filter(Boolean);
    };
    try {
      await ctx.until('every workload finished', async () => (await unfinished()).length === 0, SECS * 1000 + 240_000, 5000);
    } catch (e) {
      const left = await unfinished().catch(() => ['?']);
      for (const m of ms) ctx.log(`   ${m.me} bg log: ${(await m.s.out('tail -c 600 /tmp/tt-bg.log 2>/dev/null; ps -eo pid,etime,args | grep -E "churn|sql.py|git" | grep -v grep | head -5').catch((x) => String(x))).replace(/\n/g, ' | ')}`);
      throw new Error(`${String(e)}; unfinished: ${left.join(',')}`);
    }

    // ---- audit 1: convergence and exactness
    const failsBefore = fails.length;
    let trees = await converge(ctx, ms, 'workload', fails);
    // Unconverged trees are a snapshot taken while syncs still run: a sync's
    // staged copies are visible until its chunk renames them. Their temp
    // check moves to the next converged snapshot.
    const settled = fails.length === failsBefore;
    let bad = 0, changed = 0;
    for (const m of writers.filter((x) => !lost.has(x.me))) {
      const r = JSON.parse(await py(m, `manifest.py model ${m.root} ${m.me}`));
      const errs = (await m.s.out('cat /tmp/tt-errors.log 2>/dev/null | head -5'));
      changed += Number(await m.s.out('cat /tmp/tt-errors.log 2>/dev/null | wc -l'));
      if (r.nbad) { bad += r.nbad; ctx.log(`   ${m.me}: ${r.nbad} path(s) differ from what it left: ${JSON.stringify(r.bad.slice(0, 5))}`); }
      if (errs) ctx.log(`   ${m.me}: its own tree changed under it: ${errs.replace(/\n/g, ' | ')}`);
      ctx.log(`   ${m.me}: model ${r.want} entries`);
    }
    ctx.metric('lost_or_ghost_paths', bad);
    ctx.metric('own_tree_changed_under_writer', changed);
    const any = trees[w0.me];
    if (settled) must(() => ctx.eq(any.repl, [], 'no .pt-repl temp file is visible'));
    else ctx.log(`   workload: not converged, the temp check waits for the conflict seed's tree (${any.repl.length} staged now)`);
    const stray = any.conflicts.filter((p) => !p.startsWith('shared/') && !p.startsWith(`${SUB.slice(1)}/shared/`));
    must(() => ctx.eq(stray, [], 'conflict copies only where several writers wrote'));
    must(() => ctx.check(!any.conflicts.some((p) => /\(conflict [^)]*\).*\(conflict /.test(p)), 'no nested conflict copy'));
    must(() => ctx.eq(bad, 0, 'every writer\'s folder is exactly what it left, on every mount'));
    must(() => ctx.eq(changed, 0, 'no writer saw its own folder change under it'));

    // hot files: head and each copy hold a version someone wrote
    const written = new Set<string>();
    for (const m of writers.filter((x) => !lost.has(x.me))) for (const l of (await m.s.out('cat /tmp/tt-hot.jsonl 2>/dev/null || true')).split('\n').filter(Boolean)) written.add(JSON.parse(l).sha);
    const hotShas = (await w0.s.out(`cd /d && for f in shared/hot-* sub-area/shared/hot-*; do if [ -f "$f" ]; then sha256sum "$f"; fi; done`)).split('\n').filter(Boolean);
    const foreign = hotShas.filter((l) => !written.has(l.slice(0, 64)));
    if (lost.size) ctx.log(`   hot files: ${lost.size} writer(s) lost their log of versions; the foreign-version check is skipped`);
    else must(() => ctx.eq(foreign, [], 'every hot file and conflict copy holds a version a writer wrote'));
    ctx.log(`   hot files: ${hotShas.length} versions kept, ${any.conflicts.length} conflict copies`);

    // large file, big tree
    if (BIG) {
      for (const m of rw) {
        const got = await m.s.out(`sha256sum ${m.root}/large/blob.bin | cut -c1-64`);
        must(() => ctx.eq(got, largeSha, `${m.me} has the large file`));
      }
      const bigN = Number(await w0.s.out(`find /d/big -type f | wc -l`));
      must(() => ctx.eq(bigN, 18_000, 'the moved tree has every file it kept'));
    }

    // SQLite: every RW mount opens both databases, integrity ok, all committed rows
    for (const [db, owner] of [['wal.db', w0], ['rb.db', w1]] as const) {
      const n = Number(await owner.s.out(`cat /tmp/tt-sql-${db}.done`));
      for (const m of rw) {
        const r = await m.s.sh(`python3 -c "
import sqlite3; c=sqlite3.connect('${m.root}/db/${db}'); print(c.execute('PRAGMA integrity_check').fetchone()[0], c.execute('select count(*) from m').fetchone()[0])"`, { allowFail: true });
        must(() => ctx.eq(r.stdout.trim(), `ok ${n}`, `${m.me}: ${db} is whole with all ${n} committed rows`));
      }
      const logs = (await Promise.all(readers.map((m) => m.s.out(`cat /tmp/tt-sqlr-${db}.jsonl 2>/dev/null || true`)))).join('\n').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const corrupt = logs.filter((l) => (l.ic && l.ic !== 'ok') || /malformed|not a database|disk image/i.test(l.err ?? ''));
      const errs = logs.filter((l) => l.err);
      ctx.log(`   ${db}: ${n} rows, readers ${logs.length} reads, ${errs.length} errors (${[...new Set(errs.map((e) => e.err.slice(0, 60)))].slice(0, 3).join(' | ')})`);
      must(() => ctx.eq(corrupt.length, 0, `no reader ever saw ${db} corrupt`));
    }
    // git: fsck on every mount that has the repos, same HEAD
    for (const g of gitOk ? [w2, w3] : []) {
      const head = await g.s.out('cat /tmp/tt-git.head');
      const own = await g.s.out('cat /tmp/tt-git.done');
      must(() => ctx.eq(own, '0', `${g.me}: git fsck on its own mount`));
      for (const m of ms.filter((x) => x.kind !== 'sub')) {
        const r = await m.s.sh(`cd ${m.root}/repo-${g.me} && GIT_EXEC_PATH=/opt/tt/gitbin git -c safe.directory='*' fsck --full --no-progress 2>&1 | tail -3; git -c safe.directory='*' rev-parse HEAD`, { allowFail: true });
        must(() => ctx.check(r.exit_code === 0 && r.stdout.trim().endsWith(head), `${m.me}: repo-${g.me} passes fsck at ${head.slice(0, 8)}: ${r.stdout.slice(-300)}`));
      }
    }

    // ---- latency
    const lat: Record<string, number[]> = { fsync: [], plain: [] };
    for (const m of ms) {
      for (const l of (await m.s.out('cat /tmp/tt-lat.jsonl 2>/dev/null || true')).split('\n').filter(Boolean)) {
        const r = JSON.parse(l);
        lat[r.name.endsWith('-f') ? 'fsync' : 'plain'].push(r.ms);
        if (process.env.GV_LAT_OUT) appendFileSync(process.env.GV_LAT_OUT, JSON.stringify({ vol: v.id, name: r.name, recv: m.me, ms: r.ms, w: r.w }) + '\n');
      }
    }
    for (const [k, a] of Object.entries(lat)) {
      for (const x of a) ctx.metric(`sync_latency_${k}_ms`, x);
      ctx.log(`   sync latency, ${k} write -> visible elsewhere: n=${a.length} p50 ${quant(a, 50)} ms p95 ${quant(a, 95)} ms max ${quant(a, 100)} ms`);
    }

    // ---- deliberate conflicts
    const cw = rw.slice(0, 4);
    await w0.s.sh('mkdir -p /d/conflict/dd && echo seed > /d/conflict/de.txt && echo orig > /d/conflict/re.txt && echo k > /d/conflict/dd/k && sync');
    const seedBefore = fails.length;
    trees = await converge(ctx, ms, 'conflict seed', fails);
    if (!settled && fails.length === seedBefore) must(() => ctx.eq(trees[w0.me].repl, [], 'no .pt-repl temp file is visible once the mounts converged'));
    const [a, b] = [cw[0], cw[1]];
    await Promise.all([
      ...cw.map((m) => m.s.sh(`echo ${m.me} > /d/conflict/same.txt; sync`)),
      a.s.sh('rm /d/conflict/de.txt; sync'), b.s.sh('echo edited-by-b > /d/conflict/de.txt; sync'),
      a.s.sh('mv /d/conflict/re.txt /d/conflict/re2.txt; sync'), b.s.sh('echo re-edited > /d/conflict/re.txt; sync'),
      a.s.sh('rm -rf /d/conflict/dd && echo now-a-file > /d/conflict/dd; sync'), b.s.sh('echo new > /d/conflict/dd/new.txt; sync'),
      ...cw.map((m) => m.s.sh(`for i in $(seq 1 20); do echo ${m.me}-$i > /d/conflict/burst.txt.t && mv /d/conflict/burst.txt.t /d/conflict/burst.txt; done; sync`)),
    ]);
    trees = await converge(ctx, ms, 'conflicts', fails);
    const catAll = async (glob: string) => (await w0.s.out(`cd /d/conflict && for f in ${glob}; do [ -f "$f" ] && cat "$f"; done; true`)).split('\n').filter(Boolean);
    const same = await catAll(`same.txt 'same (conflict'*`);
    must(() => ctx.eq([...new Set(same)].sort(), cw.map((m) => m.me).sort(), 'four simultaneous writes of one file: every version is kept (path or conflict copy)'));
    const de = await w0.s.out('cat /d/conflict/de.txt 2>&1');
    const re = [await w0.s.out('cat /d/conflict/re.txt 2>&1'), await w0.s.out('cat /d/conflict/re2.txt 2>&1')];
    must(() => ctx.eq(de, 'edited-by-b', 'delete vs edit: the edit survives'));
    must(() => ctx.eq(re, ['re-edited', 'orig'], 'rename vs edit: the edit stays at the old name, the rename keeps the original'));
    const dd = await w0.s.out(`cd /d/conflict && ls -d dd* && (cat dd/new.txt 2>/dev/null; for f in dd 'dd (conflict'*; do [ -f "$f" ] && cat "$f"; done; true)`);
    must(() => ctx.check(dd.includes('new') && dd.includes('now-a-file'), `directory replaced by a file vs a write inside it: both kept (${dd.replace(/\n/g, ' | ')})`));
    const burst = trees[w0.me].conflicts.filter((p) => p.startsWith('conflict/burst'));
    must(() => ctx.check(burst.length <= 3, `a file four mounts rewrite 20 times keeps at most 3 conflict copies (${burst.length})`));
    ctx.log(`   conflicts: ${trees[w0.me].conflicts.filter((p) => p.startsWith('conflict/')).join(' | ')}`);

    // ---- head history
    const hist = await ctx.api.history(v.id, { limit: 200 });
    ctx.log(`   head history: ${hist.commits.length}${hist.next_cursor ? '+' : ''} commits, head ${(await ctx.api.getVolume(v.id)).head_commit_id}`);
    if (fails.length) throw new Error(`${fails.length} audit failure(s):\n  ${fails.join('\n  ')}`);
  },
};

export const tortureScenarios: Scenario[] = [torture];
