// The design doc's real-world scenarios (Test plan): model store, checkpoint and
// resume across hosts, shared dataset, a 4-agent swarm on one volume, SQLite.
// Sizes default to what a laptop driver can push; raise them with env on the
// load box (GV_MODEL_MB, GV_DATASET_FILES, GV_DATASET_KB, GV_SWARM_ROUNDS ...).
import { q, Skip, type Ctx, type Sandbox, type Scenario } from '../lib/harness';
import type { Change } from '../lib/model';
import { awaitFolded, replayAndCompare, type Authored } from '../lib/replay';
import { bytes, ensureGuestTool, guestTree, sha256, snapshot, upload } from '../lib/util';

const D = '/data';
const env = (k: string, d: number) => Number(process.env[k] ?? d);
const sum = async (s: Sandbox, path: string) => (await s.out(`sha256sum ${q(path)} | cut -c1-64`));

const modelStore: Scenario = {
  id: 'rw-model-store', title: 'trainer commits a model, 5 RO readers on other hosts load it, v2 arrives by pull', tags: ['multi-host', 'guest', 'realworld'], minHosts: 2,
  async run(ctx) {
    const mb = env('GV_MODEL_MB', 256), readers = env('GV_READERS', 5);
    const v = await ctx.volume();
    const trainer = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
    await trainer.sh(`mkdir -p ${D}/models && dd if=/dev/urandom of=${D}/models/model.bin bs=1M count=${mb} status=none`, { timeoutMs: 300_000 });
    const v1 = await sum(trainer, `${D}/models/model.bin`);
    await ctx.timed('trainer_commit_ms', () => trainer.commit(D));
    const rs = await Promise.all(Array.from({ length: readers }, (_, i) => ctx.sandbox({ host: 1 + i, volumes: { [D]: { volume: v.name, read_only: true } } })));
    await Promise.all(rs.map(async (r) => {
      const t = performance.now(); const got = await sum(r, `${D}/models/model.bin`); ctx.metric('first_load_cold_ms', performance.now() - t);
      ctx.eq(got, v1, `reader ${r.id} loads v1`);
      const t2 = performance.now(); await sum(r, `${D}/models/model.bin`); ctx.metric('second_load_warm_ms', performance.now() - t2);
    }));
    await trainer.sh(`dd if=/dev/urandom of=${D}/models/model.bin bs=1M count=${mb} conv=notrunc status=none`, { timeoutMs: 300_000 });
    const v2 = await sum(trainer, `${D}/models/model.bin`);
    await trainer.commit(D);
    await Promise.all(rs.map(async (r) => {
      await ctx.timed('reader_pull_ms', () => r.pull(D));
      ctx.eq(await sum(r, `${D}/models/model.bin`), v2, `reader ${r.id} loads v2 without restarting`);
    }));
    for (const m of ['first_load_cold_ms', 'second_load_warm_ms', 'reader_pull_ms']) ctx.log(`   ${m} p50 ${ctx.pct(m, 50).toFixed(0)} p99 ${ctx.pct(m, 99).toFixed(0)}`);
  },
};

const checkpoint: Scenario = {
  id: 'rw-checkpoint-resume', title: 'training loop checkpoints on background commits only; killed, resumes on another host', tags: ['multi-host', 'guest', 'realworld'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    const a = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } }, keep: true });
    // Each checkpoint is written then renamed into place, with its own checksum
    // in a side file, and `latest` is updated last: the usual atomic pattern.
    const loop = `mkdir -p ${D}/ckpt; s=0; [ -f ${D}/ckpt/latest ] && s=$(cat ${D}/ckpt/latest);
      while :; do s=$((s+1)); head -c 4194304 /dev/urandom > ${D}/ckpt/.tmp && sha256sum ${D}/ckpt/.tmp | cut -c1-64 > ${D}/ckpt/step-$s.sha &&
      mv ${D}/ckpt/.tmp ${D}/ckpt/step-$s && echo $s > ${D}/ckpt/latest; sleep 1; done`;
    // A managed process: an exec's background children die with the exec.
    await ctx.api.startProcess(a.id, loop);
    await Bun.sleep(env('GV_TRAIN_SECS', 20) * 1000);
    await ctx.api.deleteSandbox(a.id);   // mid-run; no explicit commit anywhere
    const b = await ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } });
    const latest = Number(await b.out(`cat ${D}/ckpt/latest`));
    ctx.check(latest >= 5, `training reached step ${latest} before the kill`);
    ctx.eq(await b.out(`sha256sum ${D}/ckpt/step-${latest} | cut -c1-64`), await b.out(`cat ${D}/ckpt/step-${latest}.sha`), 'the latest committed checkpoint is complete');
    await ctx.api.startProcess(b.id, loop);
    await ctx.until('training continues from the checkpoint', async () => Number(await b.out(`cat ${D}/ckpt/latest`)) > latest, 20_000, 1000);
  },
};

const dataset: Scenario = {
  id: 'rw-shared-dataset', title: 'dataset uploaded from outside, N parallel readers, a curator edits, readers see it only after pull', tags: ['multi-host', 'guest', 'realworld', 'slow'], minHosts: 2,
  async run(ctx) {
    const nFiles = env('GV_DATASET_FILES', 10_000), kb = env('GV_DATASET_KB', 100), nReaders = env('GV_DATASET_READERS', 10);
    const v = await ctx.volume();
    const files = Array.from({ length: nFiles }, (_, i) => ({ path: `/shards/${String(Math.floor(i / 500)).padStart(3, '0')}/item-${i}.bin`, data: bytes(i + 1, kb * 1024) }));
    const up = await ctx.timed('dataset_upload_ms', () => upload(ctx.api, v.id, files, { parallel: 32 }));
    ctx.eq(up.files, nFiles, 'dataset uploaded');
    // Ordered by path, as `LC_ALL=C sort -k2` orders the guest's sha256sum lines.
    const want = sha256([...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => `${sha256(f.data)}  .${f.path}`).join('\n') + '\n');
    const readers = await Promise.all(Array.from({ length: nReaders }, (_, i) => ctx.sandbox({ host: i, volumes: { [D]: { volume: v.name, read_only: true } } })));
    const curator = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
    const treeSum = (s: Sandbox) => s.out(`cd ${D} && find ./shards -type f -exec sha256sum {} + | LC_ALL=C sort -k2 | sha256sum | cut -c1-64`);
    await Promise.all(readers.map(async (r) => {
      const t = performance.now(); ctx.eq(await treeSum(r), want, `reader ${r.id} reads the whole dataset intact`); ctx.metric('read_all_ms', performance.now() - t);
    }));
    await curator.sh(`mkdir -p ${D}/shards/new && head -c 100000 /dev/urandom > ${D}/shards/new/extra.bin && rm -rf ${D}/shards/000`);
    await curator.commit(D);
    for (const r of readers) ctx.eq(await r.out(`test -d ${D}/shards/000 && echo old || echo new`), 'old', 'readers keep their view until they pull');
    await Promise.all(readers.map((r) => ctx.timed('reader_pull_ms', () => r.pull(D))));
    for (const r of readers) ctx.eq(await r.out(`test -d ${D}/shards/000 && echo old || (test -f ${D}/shards/new/extra.bin && echo new)`), 'new', 'readers see the curator after pull');
  },
};

const swarm: Scenario = {
  id: 'rw-agent-swarm', title: '4 agents over 2 hosts on one volume: writers commit, readers pull, exact LWW, nothing mixed in a file', tags: ['multi-host', 'guest', 'realworld'], minHosts: 2,
  async run(ctx) {
    const rounds = env('GV_SWARM_ROUNDS', 10);
    const v = await ctx.volume();
    const [A, B, C, D4] = await Promise.all([0, 1, 1, 0].map((h) => ctx.sandbox({ host: h, volumes: { [D]: { volume: v.name } } })));
    const authored: Authored = new Map();
    // Each file body is one token repeated: any mix of two writers inside a file is detectable.
    const body = (who: string, r: number) => Array(64).fill(`${who}.${r}`).join('\n') + '\n';
    const write = async (s: Sandbox, who: string, r: number) => {
      const ch: Change = { writes: new Map(), deletes: new Set() };
      const shared = `/shared/k${r % 3}`, own = `/${who}/r${r}`;
      for (const p of [shared, own]) { await s.sh(`mkdir -p "$(dirname ${D}${p})" && printf %s ${q(body(who, r))} > ${D}${p}`); ch.writes.set(p, body(who, r)); }
      const res = await s.commit(D);
      if (res.outcome !== 'noop') authored.set(res.commit_id, ch);
      return res;
    };
    const read = async (s: Sandbox) => {
      const p = await s.pull(D);
      // A pull commits pending changes first; a reader has none, but record one if it appears.
      if (p.commit && p.commit.outcome !== 'noop') authored.set(p.commit.commit_id, { writes: new Map(), deletes: new Set() });
      const tree = await guestTree(s, D);
      for (const [path, text] of Object.entries(tree)) {
        const toks = new Set(text.trim().split('\n'));
        ctx.check(toks.size === 1, `${path} holds exactly one writer's bytes (${[...toks].slice(0, 3)})`);
      }
      ctx.eq(tree, await snapshot(ctx.api, v.id, p.mounted_commit_id), 'a pull shows exactly the merged head it mounted');
    };
    for (let r = 0; r < rounds; r++) {
      await Promise.all([write(A, 'A', r), read(B), write(C, 'C', r), read(D4)]);
      await Promise.all([write(B, 'B', r), read(A), write(D4, 'D', r), read(C)]);
    }
    await awaitFolded(ctx.api, v.id, authored.keys());
    const res = await replayAndCompare(ctx.api, v.id, authored);
    ctx.eq(res.lost, [], 'every commit landed');
    ctx.eq(res.uncovered, [], 'every write landed in a commit of its mount');
    ctx.eq(res.got, res.want, 'final state is exactly the per-file LWW replay');
  },
};

const sqlite: Scenario = {
  id: 'rw-sqlite', title: 'single writer commits a SQLite db, readers pull and query', tags: ['multi-host', 'guest', 'realworld'], minHosts: 2,
  async run(ctx: Ctx) {
    const v = await ctx.volume();
    const w = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
    if (!(await ensureGuestTool(w, 'sqlite3'))) throw new Skip('sqlite3 not installable in the guest; bake it into gv-base');
    await w.sh(`sqlite3 ${D}/app.db "create table t(id integer primary key, v text); pragma journal_mode=delete;"`);
    await w.sh(`for i in $(seq 1 500); do echo "insert into t(v) values('r$i');"; done | sqlite3 ${D}/app.db`);
    await w.commit(D);
    const r = await ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name, read_only: true } } });
    if (!(await ensureGuestTool(r, 'sqlite3'))) throw new Skip('sqlite3 not installable in the reader');
    ctx.eq(await r.out(`sqlite3 -readonly ${D}/app.db "select count(*) from t"`), '500', 'reader queries the committed db');
    await w.sh(`sqlite3 ${D}/app.db "insert into t(v) values('late')"`); await w.commit(D);
    await r.pull(D);
    ctx.eq(await r.out(`sqlite3 -readonly ${D}/app.db "select count(*) from t"`), '501', 'reader sees the new row after pull');
    ctx.eq(await r.out(`sqlite3 -readonly ${D}/app.db "pragma integrity_check"`), 'ok', 'db integrity after pull');
  },
};

export const realWorldScenarios: Scenario[] = [modelStore, checkpoint, dataset, swarm, sqlite];
