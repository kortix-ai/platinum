// Red-team findings, reproduced on real VMs. Each case builds the fault the
// finding describes and checks the outcome the fix promises. Some need a
// look at rows the API does not expose (merge jobs, template caps), which
// they read from the rig database; the only writes to it simulate a lost
// host report and insert a rig template row.
import { SQL } from 'bun';
import { ApiError, expectError, type Api } from '../lib/api';
import { hostctl } from '../lib/hostctl';
import { Skip, type Ctx, type Sandbox, type Scenario } from '../lib/harness';
import { bytes, chunks, guestWrite, MiB, s3, sha256, snapshot } from '../lib/util';

const D = '/data';
const DAY = 86_400_000;

let pg: SQL | null = null;
function db(): SQL {
  const url = process.env.GV_DB_URL ?? `postgres://${process.env.USER}@127.0.0.1:5432/${process.env.GV_DB ?? 'pt_good_volumes'}`;
  return (pg ??= new SQL(url));
}

async function gatewayIdx(ctx: Ctx, volumeId: string): Promise<number> {
  const [r] = await db()`SELECT gateway_host_id FROM volumes WHERE id = ${volumeId}`;
  const i = ctx.rig.hosts.findIndex((h) => h.id === r?.gateway_host_id);
  if (i < 0) throw new Error(`volume ${volumeId} has no gateway among the rig hosts (${r?.gateway_host_id})`);
  return i;
}

const commitKey = (ctx: Ctx, volumeId: string, commitId: string, file: string) =>
  `${ctx.rig.s3.prefix}/vol/${ctx.rig.orgId}/${volumeId}/commits/${commitId}/${file}`;
const blockKey = (ctx: Ctx, sha: string) => `${ctx.rig.s3.prefix}/vol/${ctx.rig.orgId}/blocks/${sha.slice(0, 2)}/${sha}`;

async function metric(ctx: Ctx, name: string): Promise<number> {
  const r = await fetch(`${ctx.rig.cp}/metrics`, { headers: { authorization: `Bearer ${ctx.rig.adminToken}` } });
  const m = new RegExp(`^${name}(?:\\{[^}]*\\})? ([0-9.e+-]+)$`, 'm').exec(await r.text());
  return m ? Number(m[1]) : NaN;
}

/** The alert-cron query for vol_merge_failed, by job. */
async function alertingJobs(volumeId: string): Promise<string[]> {
  const rows = await db()`SELECT j.id FROM volume_merge_jobs j WHERE j.volume_id = ${volumeId} AND j.state = 'failed'
    AND j.superseded_at IS NULL AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = j.volume_id AND v.deleted_at IS NULL)`;
  return rows.map((r: any) => r.id);
}

/** Commits through the API until one is accepted (a commit may be refused while S3 is out). */
async function commitRetry(ctx: Ctx, s: Sandbox, timeoutMs = 180_000) {
  return ctx.until('a commit is accepted', () => s.commit(D).catch(() => null), timeoutMs, 3000);
}

async function hostAgentPids(alias: string): Promise<string> {
  return (await hostctl.sh(alias, `echo "$(systemctl show -p MainPID --value platinum-host-agent) $(pgrep -f -- '[_]_vold' | head -1)"`)).trim();
}

/** A path map in the order snapshot() returns, so equal trees compare equal. */
const sorted = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));

const readSha = async (api: Api, v: string, path: string, at?: string) => sha256((await api.read(v, path, { at })).body);

// ------------------------------------------------------------------ poisoned merge job
const poisonedMerge: Scenario = {
  id: 'rt-poisoned-merge', title: 'a poisoned merge job inside a batch: the others land, it parks and alerts, admin retry merges it',
  tags: ['chaos', 'multi-host', 'guest', 'slow', 'redteam'], minHosts: 2,
  async run(ctx) {
    if (!ctx.rig.s3.accessKey) throw new Skip('no S3 credentials in .rig.env');
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/seed', 'seed');
    const g = await gatewayIdx(ctx, v.id);
    const w = (g + 1) % ctx.rig.hosts.length;
    const gw = ctx.rig.hosts[g].alias, wr = ctx.rig.hosts[w].alias;
    ctx.log(`   gateway ${gw}, writers on ${wr}`);
    const N = 5, P = 3; // five writers; the fourth one's side commit is poisoned
    const s = await Promise.all(Array.from({ length: N }, () => ctx.sandbox({ host: w, volumes: { [D]: { volume: v.name } } })));
    for (let i = 0; i < N; i++) await guestWrite(s[i], `${D}/w${i + 1}`, `w${i + 1}-v1`);
    const mounts = await Promise.all(s.map(async (x) => (await ctx.api.sandboxMount(x.id, D)).id));

    // The gateway loses S3 while the side commits queue up: the first merge
    // stalls on its reads, and the ones behind it wait for it, so the
    // poisoned side commit is corrupted before anything reads it. Once S3
    // is back, the rest go as one batch with the poisoned job inside it.
    let blocked!: () => void;
    const installed = new Promise<void>((r) => { blocked = r; });
    const outage = hostctl.blockS3(gw, 45_000, blocked);
    await installed;
    for (let i = 0; i < N; i++) await s[i].sh(`sync ${D}`).then(() => ctx.api.mountCommit(s[i].id, D, false));
    const side = await ctx.until('every side commit is recorded', async () => {
      const rows = await db()`SELECT j.id, j.side_commit_id, c.mount_id FROM volume_merge_jobs j JOIN volume_commits c ON c.id = j.side_commit_id
        WHERE j.volume_id = ${v.id} ORDER BY j.seq`;
      return rows.length >= N - 1 ? rows : null;
    }, 40_000, 500);
    const job = side.find((r: any) => r.mount_id === mounts[P]);
    ctx.check(job, `the fourth writer's commit is a queued side commit (${side.map((r: any) => r.mount_id).join(',')})`);
    ctx.log(`   ${side.length} side commits queued; poisoning ${job.side_commit_id} (job ${job.id})`);
    const client = s3(ctx.rig);
    const key = commitKey(ctx, v.id, job.side_commit_id, 'index.bin');
    const original = new Uint8Array(await client.file(key).arrayBuffer());
    await client.write(key, original.subarray(0, 12));
    const [st] = await db()`SELECT state, attempts FROM volume_merge_jobs WHERE id = ${job.id}`;
    ctx.check(st.state !== 'done', `the poisoned job had not merged yet (${st.state})`);
    await outage;

    // The jobs ahead of it land; then the FIFO waits on the poisoned job
    // alone. The writers' host loses S3 before it parks, so the mount cannot
    // resubmit (and supersede it) until the admin retry.
    await ctx.until('the jobs ahead of the poisoned one merge', async () => (await snapshot(ctx.api, v.id))[`/w${P}`] === `w${P}-v1`, 180_000, 2000);
    let wBlocked!: () => void;
    const wInstalled = new Promise<void>((r) => { wBlocked = r; });
    const writerOutage = hostctl.blockS3(wr, 420_000, wBlocked);
    await wInstalled;
    const parked = await ctx.until('the poisoned job parks', async () => {
      const [r] = await db()`SELECT state, attempts, error FROM volume_merge_jobs WHERE id = ${job.id}`;
      return r?.state === 'failed' ? r : null;
    }, 360_000, 3000);
    ctx.log(`   parked after ${parked.attempts} attempts: ${String(parked.error).slice(0, 200)}`);
    ctx.check(/merge job vj_/.test(String(parked.error)), 'the gateway blamed the job itself');
    ctx.eq(await alertingJobs(v.id), [job.id], 'vol_merge_failed fires for exactly the poisoned job');
    ctx.check(await metric(ctx, 'aec_vol_merge_failed') >= 1, 'aec_vol_merge_failed counts it');
    await ctx.until('the job behind the poisoned one merges', async () => (await snapshot(ctx.api, v.id))[`/w${N}`] === `w${N}-v1`, 180_000, 2000);
    ctx.check(!(await snapshot(ctx.api, v.id))[`/w${P + 1}`], 'the poisoned changes are not on the head yet');

    // Repair the object, then the admin retry merges the parked job. If the
    // mount got its resubmission through first, the job is superseded and
    // the retry must refuse (it would re-apply stale bytes); either way the
    // changes land exactly once.
    await client.write(key, original);
    const r = await ctx.admin.http.json('POST', `/internal/admin/vol/merge-jobs/${job.id}/retry`, { body: {} }).catch((e) => e);
    if (r instanceof ApiError) {
      ctx.eq([r.status, r.code], [409, 'conflict'], 'a retry of a superseded job is refused');
      const [sup] = await db()`SELECT superseded_at FROM volume_merge_jobs WHERE id = ${job.id}`;
      ctx.check(sup?.superseded_at, 'the job was superseded by the mount committing its changes again');
      ctx.log('   the mount resubmitted before the admin retry; retry refused as superseded');
    } else {
      ctx.eq(r.state, 'pending', 'admin retry requeues the job');
    }
    await ctx.until('the poisoned changes land', async () => (await snapshot(ctx.api, v.id))[`/w${P + 1}`] === `w${P + 1}-v1`, 180_000, 2000);
    ctx.eq(await alertingJobs(v.id), [], 'the alert clears');
    await writerOutage;
    const want: Record<string, string> = { '/seed': 'seed' };
    for (let i = 1; i <= N; i++) want[`/w${i}`] = `w${i}-v1`;
    await ctx.until('every mount is clean again', async () => (await ctx.api.volumeMounts(v.id)).mounts.every((m) => m.state === 'mounted'), 180_000, 3000);
    ctx.eq(await snapshot(ctx.api, v.id), sorted(want), 'nothing lost, nothing mixed');
    const [{ n }] = await db()`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id} AND state IN ('pending','running')`;
    ctx.eq(n, 0, 'the merge queue is empty');
  },
};

// ------------------------------------------------------------------ S3 blip during merges
const s3BlipMerges: Scenario = {
  id: 'rt-s3-blip-merges', title: 'S3 drops on the gateway host while merges run: every commit lands, no job parks',
  tags: ['chaos', 'multi-host', 'guest', 'slow', 'redteam'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/seed', 'seed');
    const g = await gatewayIdx(ctx, v.id);
    const writers = await Promise.all([0, 1, 2, 3].map((i) => ctx.sandbox({ host: i, volumes: { [D]: { volume: v.name } } })));
    const ROUNDS = 8;
    let outage: Promise<void> | null = null;
    let refused = 0;
    for (let r = 1; r <= ROUNDS; r++) {
      if (r === 3) outage = hostctl.blockS3(ctx.rig.hosts[g].alias, 25_000);
      await Promise.all(writers.map(async (s, i) => {
        await s.sh(`mkdir -p ${D}/w${i} && printf %s ${r} > ${D}/w${i}/r${r} && printf %s ${r} > ${D}/w${i}/latest && sync ${D}`);
        await ctx.api.mountCommit(s.id, D, false).catch(() => { refused++; });
      }));
      await Bun.sleep(1500);
    }
    await outage;
    ctx.log(`   ${refused} commit call(s) refused during the outage (the background commit carries them)`);
    for (const s of writers) await commitRetry(ctx, s);
    const want: Record<string, string> = { '/seed': 'seed' };
    for (let i = 0; i < writers.length; i++) {
      for (let r = 1; r <= ROUNDS; r++) want[`/w${i}/r${r}`] = String(r);
      want[`/w${i}/latest`] = String(ROUNDS);
    }
    await ctx.until('every commit merged', async () => {
      const [{ n }] = await db()`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${v.id} AND state IN ('pending','running')`;
      return n === 0 && JSON.stringify(await snapshot(ctx.api, v.id)) === JSON.stringify(sorted(want));
    }, 300_000, 3000).catch(() => null);
    ctx.eq(await snapshot(ctx.api, v.id), sorted(want), 'every write of every round is on the head');
    const failed = await db()`SELECT id, error FROM volume_merge_jobs WHERE volume_id = ${v.id} AND state = 'failed'`;
    ctx.eq(failed.map((f: any) => `${f.id}: ${String(f.error).slice(0, 120)}`), [], 'no merge job was charged for the outage');
  },
};

// ------------------------------------------------------------------ expired commits after a sweep
const expiredAfterSweep: Scenario = {
  id: 'rt-expired-after-sweep', title: 'restore, fork and tag of commits expired and swept to trash: blocks come back and stay',
  tags: ['api', 'slow', 'redteam'],
  async run(ctx) {
    if (!ctx.rig.s3.accessKey) throw new Skip('no S3 credentials in .rig.env');
    // A sweep on a clock days ahead takes objects a host verified minutes
    // ago and still trusts for 12 h (it would skip their upload and commit
    // a reference to nothing). Nothing in real time can do that; here the
    // hosts' known-present caches are dropped afterwards, by restarting the
    // volume daemon and the agent on each host, which no VM needs by then.
    ctx.defer(async () => {
      await Promise.all(ctx.rig.hosts.map((h) => hostctl.sh(h.alias, `pkill -9 -f -- '[_]_vold' || true; systemctl restart platinum-host-agent`)));
      await Bun.sleep(30_000); // registered, beating and vol-capable again
    });
    const v = await ctx.volume();
    // Fresh bytes every run: this case sweeps on a clock days ahead, which
    // is further than a host's 12 h known-present cache is built to trust,
    // so content an earlier run had swept must never be written again.
    const seed = Date.now() % 1_000_000_000;
    const data = [bytes(seed + 1, 3 * MiB), bytes(seed + 2, 3 * MiB), bytes(seed + 3, 3 * MiB)];
    const ids: string[] = [];
    for (const d of data) ids.push((await ctx.api.write(v.id, '/x', d)).commit_id);
    // Each write replaces /x in place, so only the commit that wrote a
    // version reaches its blocks. A fourth version stays on the head (a
    // deleted file's blocks would stay in the head image, and live).
    await ctx.api.write(v.id, '/x', bytes(seed + 4, 3 * MiB));
    // Past the 50 retained head commits, so the three fall out of retention.
    for (let i = 0; i < 52; i++) await ctx.api.write(v.id, '/pad', `${i}`);
    const shas = data.map((d) => chunks(d).map((c) => sha256(c)));
    const client = s3(ctx.rig);
    const present = async (sha: string) => client.exists(blockKey(ctx, sha));

    // Age the history ten days (as if written then), so retention on the
    // real clock expires the three and the CP's own hourly pass agrees with
    // it. Retention first, alone (the sweep of an org with no objects is
    // instant); then this org's sweep with its clock 3 days ahead, so the
    // fresh objects count as older than the 48 h trash window.
    await db()`UPDATE volume_commits SET created_at = created_at - interval '10 days' WHERE volume_id = ${v.id}`;
    // The sweep never takes an object newer than the org's oldest active
    // intent (an upload in flight may reference it). An intent an earlier
    // scenario's fault left behind holds until its lease runs out.
    const [{ t0 }] = await db()`SELECT min(created_at) AS t0 FROM volume_commits WHERE volume_id = ${v.id} AND id = ${ids[0]}`;
    await ctx.until('no older upload intent is active in the org', async () => {
      const [{ n }] = await db()`SELECT count(*)::int AS n FROM volume_commit_intents WHERE org_id = ${ctx.rig.orgId} AND state = 'active'
        AND created_at < ${t0}::timestamptz + interval '10 days'`;
      return n === 0;
    }, 900_000, 5000);
    const gc0 = await ctx.admin.http.json('POST', '/internal/admin/vol/gc/run', { body: { wait: true, org_id: 'org_rt_retention_only' }, timeoutMs: 600_000 });
    ctx.log(`   retention: ${JSON.stringify(gc0.retention)}`);
    const expired = await db()`SELECT id FROM volume_commits WHERE volume_id = ${v.id} AND expired_at IS NOT NULL AND purged_at IS NULL`;
    ctx.check(ids.every((id) => expired.some((e: any) => e.id === id)), `the three commits expired (${expired.length} expired)`);
    const now = Date.now();
    const gc1 = await ctx.admin.http.json('POST', '/internal/admin/vol/gc/run', { body: { wait: true, org_id: ctx.rig.orgId, retention: false, now_ms: now + 3 * DAY }, timeoutMs: 1_800_000 });
    ctx.log(`   sweep at +3 d: ${JSON.stringify(gc1.sweeps).slice(0, 400)}`);
    ctx.check(gc1.sweeps?.[0]?.ran === true, 'the sweep ran to the end');
    const kept = await Promise.all(shas.map(async (ss) => (await Promise.all(ss.map(present))).filter(Boolean).length));
    ctx.eq(kept, [0, 0, 0], 'the sweep quarantined every block only they reached (per commit, blocks still in place)');

    const r = await ctx.api.restore(v.id, ids[0]);
    ctx.log(`   restore -> ${r.id}`);
    const f = await ctx.api.fork(v.id, ctx.name('fork'), ids[1]);
    ctx.defer(() => ctx.deleteVolumeWhenFree(f.id));
    await ctx.api.tag(v.id, 'rt-expired', ids[2]);
    const check = async (when: string) => {
      ctx.eq(await readSha(ctx.api, v.id, '/x'), sha256(data[0]), `${when}: the restored head reads the expired commit's bytes`);
      ctx.eq(await readSha(ctx.api, f.id, '/x'), sha256(data[1]), `${when}: the fork reads its expired source's bytes`);
      ctx.eq(await readSha(ctx.api, v.id, '/x', 'rt-expired'), sha256(data[2]), `${when}: the tag reads its expired commit's bytes`);
      const missing = (await Promise.all(shas.flat().map(async (s) => ((await present(s)) ? null : s)))).filter(Boolean);
      ctx.eq(missing, [], `${when}: every block is back under blocks/`);
    };
    await check('after the claim');
    // A later sweep, past the trash window: live objects stay, nothing a
    // retained commit reaches is deleted.
    const gc2 = await ctx.admin.http.json('POST', '/internal/admin/vol/gc/run', { body: { wait: true, org_id: ctx.rig.orgId, retention: false, now_ms: now + 6 * DAY }, timeoutMs: 1_800_000 });
    ctx.log(`   sweep at +6 d: ${JSON.stringify(gc2.sweeps).slice(0, 400)}`);
    ctx.check(gc2.sweeps?.[0]?.ran === true, 'the second sweep ran to the end');
    await check('after a sweep past the trash window');
  },
};

// ------------------------------------------------------------------ crafted dirent names
const craftedDirents: Scenario = {
  id: 'rt-crafted-dirents', title: "dirent names '..' and 'a/' crafted with debugfs, then committed: refused safely, the daemon serves other mounts",
  tags: ['guest', 'multi-host', 'redteam'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('bad');
    const v2 = await ctx.volume('ok');
    await ctx.api.write(v.id, '/keep', 'keep');
    const alias = ctx.rig.hosts[0].alias;
    const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
    const other = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v2.name } } });
    const peer = await ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } });
    const pids = await hostAgentPids(alias);

    // Two names of the same length as the ones they replace, written into
    // the directory block itself: ".." (a second parent entry) and "a/".
    await s.sh(`mkdir -p ${D}/d && printf one > ${D}/d/XQ && printf two > ${D}/d/ZQ && sync`);
    const crafted = await s.sh(`set -e
      dev=$(awk '$2=="${D}"{print $1}' /proc/mounts)
      umount ${D}
      # Without metadata checksums the kernel reads the crafted block back,
      # so the names reach whatever parses the image next.
      e2fsck -fy $dev >/dev/null 2>&1 || true
      tune2fs -O ^metadata_csum $dev >/dev/null 2>&1 || { echo "tune2fs failed" >&2; exit 3; }
      blk=$(debugfs -R "blocks /d" $dev 2>/dev/null | awk '{print $1}')
      bs=$(debugfs -R stats $dev 2>/dev/null | awk -F: '/^Block size/{gsub(/ /,"",$2);print $2}')
      dd if=$dev of=/tmp/blk bs=$bs skip=$blk count=1 status=none
      for pair in XQ:.. ZQ:a/; do
        off=$(grep -obUa "\${pair%%:*}" /tmp/blk | head -1 | cut -d: -f1)
        printf %s "\${pair#*:}" | dd of=/tmp/blk bs=1 seek=$off conv=notrunc status=none
      done
      dd if=/tmp/blk of=$dev bs=$bs seek=$blk count=1 conv=notrunc,fsync status=none
      echo 3 > /proc/sys/vm/drop_caches
      mount $dev ${D}
      ls -a ${D}/d | tr '\\n' ' '`, { allowFail: true, timeoutMs: 120_000 });
    ctx.log(`   crafted (exit ${crafted.exit_code}): ${crafted.stdout.trim().slice(-120)} ${crafted.stderr.trim().slice(0, 200)}`);
    ctx.eq(crafted.exit_code, 0, 'the guest rewrote its own directory block and remounted');

    // A peer commit first, so the crafted one is a side commit and reaches
    // the merge path if the commit side lets it through.
    await guestWrite(peer, `${D}/peer`, 'peer'); await peer.commit(D);
    const r = await s.commit(D).catch((e) => e);
    ctx.log(`   crafted commit: ${r instanceof Error ? String(r).slice(0, 300) : `${r.outcome} ${r.commit_id} skipped=${JSON.stringify(r.skipped).slice(0, 200)}`}`);
    await Bun.sleep(5000);
    const entries = await ctx.api.lsAll(v.id, '/');
    // Every listed path is plain components; the crafted pair would show up
    // as a '..' component or an entry named 'a/' under /d.
    const bad = entries.filter((e) => !/^(\/[A-Za-z0-9._+-]+)+$/.test(e.path) || e.path.split('/').some((c) => c === '..' || c === '.'));
    ctx.eq(bad.map((e) => e.path), [], 'no crafted name reaches the volume');
    ctx.log(`   entries under /d: ${entries.filter((e) => e.path.startsWith('/d')).map((e) => e.path).join(' ') || 'none'}`);
    const head = await snapshot(ctx.api, v.id);
    ctx.eq([head['/keep'], head['/peer']], ['keep', 'peer'], 'the rest of the volume is intact');
    ctx.eq(await hostAgentPids(alias), pids, 'the host-agent and the volume daemon did not restart');
    await guestWrite(other, `${D}/after`, 'after');
    const ro = await other.commit(D);
    ctx.check(['fast', 'merged', 'queued'].includes(ro.outcome), `another mount on the same host still commits (${ro.outcome})`);
    ctx.eq(await ctx.api.readText(v2.id, '/after'), 'after', 'and its data lands');
    ctx.eq((await s.sh('echo alive')).stdout.trim(), 'alive', 'the crafting guest itself is still served');
  },
};

// ------------------------------------------------------------------ pause with a failed freeze
const pauseFreezeFails: Scenario = {
  id: 'rt-pause-freeze-fails', title: 'pause while the volume cannot be frozen: the stop is disk-only, resume cold-boots, the data is kept',
  tags: ['guest', 'slow', 'redteam'],
  async run(ctx) {
    const v = await ctx.volume();
    const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } }, keep: true });
    ctx.defer(() => ctx.api.deleteSandbox(s.id));
    await s.sh(`printf before > ${D}/before && sync && echo m > /dev/shm/marker`);
    const boot = (await s.out('cat /proc/sys/kernel/random/boot_id'));
    // Frozen already: the stop's own freeze of this mount fails (EBUSY).
    await s.sh(`(for i in $(seq 1 50); do fsfreeze -f ${D} 2>/dev/null && exit 0; sleep 0.2; done; python3 -c "import fcntl,os;fcntl.ioctl(os.open('${D}',os.O_RDONLY),0xC0045877,0)") 2>&1`);
    await ctx.api.lifecycle(s.id, 'pause');
    await ctx.waitState(s.id, 'stopped', 180_000);
    // The final commit landed; only the memory image is unusable. The mount
    // must not read unflushed (that refused the volume's delete for good).
    await Bun.sleep(5000);
    const parked = await ctx.api.sandboxMount(s.id, D);
    ctx.eq(parked.state, 'parked', 'the paused mount is parked, not unflushed');
    ctx.eq((await snapshot(ctx.api, v.id))['/before'], 'before', 'the pause committed the data');
    await ctx.api.lifecycle(s.id, 'resume');
    await ctx.waitState(s.id, 'running', 180_000);
    ctx.check((await s.out('cat /proc/sys/kernel/random/boot_id')) !== boot, 'resume cold-booted instead of resuming the memory image');
    ctx.eq((await s.sh('cat /dev/shm/marker 2>/dev/null || echo gone', { allowFail: true })).stdout.trim(), 'gone', 'no RAM state came back');
    ctx.eq(await s.out(`cat ${D}/before`), 'before', 'the data written before the pause is there');
    await guestWrite(s, `${D}/after`, 'after');
    await commitRetry(ctx, s);
    const snap = await snapshot(ctx.api, v.id);
    ctx.eq([snap['/before'], snap['/after']], ['before', 'after'], 'both writes are on the volume');
    ctx.eq((await ctx.api.sandboxMount(s.id, D)).state, 'mounted', 'the mount is clean');
  },
};

// ------------------------------------------------------------------ clean reboot with an unflushed mount
const rebootUnflushed: Scenario = {
  id: 'rt-reboot-unflushed', title: 'clean host reboot with an unflushed mount: the overlay survives and its data lands after',
  tags: ['chaos', 'guest', 'slow', 'redteam'],
  async run(ctx) {
    if (process.env.GV_CHAOS_REBOOT !== '1') throw new Skip('reboots a host; run with GV_CHAOS_REBOOT=1');
    const h = 0;
    const alias = ctx.rig.hosts[h].alias;
    const v = await ctx.volume();
    const s = await ctx.sandbox({ host: h, volumes: { [D]: { volume: v.name } }, keep: true });
    await guestWrite(s, `${D}/committed`, 'yes'); await s.commit(D);
    const headBefore = (await ctx.api.getVolume(v.id)).head_commit_id;
    let blocked!: () => void;
    const installed = new Promise<void>((r) => { blocked = r; });
    void hostctl.blockS3(alias, 900_000, blocked).catch(() => {}); // the reboot drops the rule
    await installed;
    await s.sh(`printf kept > ${D}/dirty && sync ${D}`);
    await ctx.api.deleteSandbox(s.id);
    const m = await ctx.until('the mount is unflushed', async () => (await ctx.api.volumeMounts(v.id)).mounts.find((x) => x.state === 'unflushed'), 120_000, 2000);
    ctx.log(`   ${m.id} unflushed at generation ${m.generation}`);
    // The nft drop goes when shutdown flushes the ruleset, and the final
    // commit would land before the reboot. The store's name resolving to
    // nowhere survives the shutdown and the boot, until the case lifts it.
    const host = ctx.rig.s3.endpoint.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const unpin = `sed -i '/# gv-rt-reboot$/d' /etc/hosts`;
    ctx.defer(() => hostctl.sh(alias, unpin));
    await hostctl.sh(alias, `${unpin}; printf '0.0.0.0 ${host} # gv-rt-reboot\n:: ${host} # gv-rt-reboot\n' >> /etc/hosts`);
    await hostctl.cleanReboot(alias);
    const kept = await hostctl.sh(alias, `journalctl -u platinum-host-agent -b -o cat --no-pager | grep -c '${m.id}/g${m.generation}: kept across a host restart' || true`);
    ctx.check(Number(kept.trim()) >= 1, 'vold kept the closed overlay across the reboot');
    // (Read from the database: this host may be the volume's gateway, and it
    // cannot reach the store yet.)
    const [vrow] = await db()`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`;
    ctx.eq(vrow.head_commit_id, headBefore, 'nothing landed while the store was unreachable');
    ctx.eq((await ctx.api.volumeMounts(v.id)).mounts.find((x) => x.id === m.id)?.state, 'unflushed', 'the mount still reads unflushed');
    await hostctl.sh(alias, unpin);
    await ctx.until('the overlay drains after the reboot', async () => (await snapshot(ctx.api, v.id))['/dirty'] === 'kept', 300_000, 3000);
    ctx.eq(await snapshot(ctx.api, v.id), sorted({ '/committed': 'yes', '/dirty': 'kept' }), 'the unflushed write landed');
    await ctx.until('the mount row ends', async () => !(await ctx.api.volumeMounts(v.id)).mounts.some((x) => x.id === m.id), 120_000, 2000);
  },
};

// ------------------------------------------------------------------ stale generation cold start
const staleGeneration: Scenario = {
  id: 'rt-stale-generation', title: 'cold start of a stale unflushed generation: its own writes come back, newer edits elsewhere are not overwritten',
  tags: ['chaos', 'multi-host', 'guest', 'slow', 'redteam'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/shared', 'v0');
    const alias = ctx.rig.hosts[0].alias;
    const a = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
    const b = await ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } });
    await guestWrite(a, `${D}/a1`, 'a1'); await a.commit(D);

    // Phase 1: A stops with S3 out, B edits /shared meanwhile, A cold-starts
    // on the same host while its generation is still unflushed.
    let blocked!: () => void;
    const installed = new Promise<void>((r) => { blocked = r; });
    const outage = hostctl.blockS3(alias, 120_000, blocked);
    await installed;
    await a.sh(`printf a2 > ${D}/a2 && sync ${D}`);
    await ctx.api.lifecycle(a.id, 'stop');
    await ctx.waitState(a.id, 'stopped', 180_000);
    const m1 = await ctx.waitMount(a.id, D, 'unflushed', 60_000);
    await b.pull(D);
    await guestWrite(b, `${D}/shared`, 'v1'); await b.commit(D);
    await ctx.api.lifecycle(a.id, 'start');
    await ctx.waitState(a.id, 'running', 180_000);
    const m2 = await ctx.api.sandboxMount(a.id, D);
    ctx.log(`   generation ${m1.generation} -> ${m2.generation} (${m2.state})`);
    // The same generation comes back with its overlays, unless it finished
    // draining just before the start (the stop's final commit waits out most
    // of the outage); then the start cold-boots on the head, which has it.
    ctx.check(m2.generation >= m1.generation, `the generation was reopened or replaced at head (${m1.generation} -> ${m2.generation})`);
    ctx.eq(await a.out(`cat ${D}/a2`), 'a2', "A's unflushed write is back in its guest");
    await guestWrite(a, `${D}/a3`, 'a3');
    await outage;
    await commitRetry(ctx, a);
    await ctx.until('A drains', async () => { const s = await snapshot(ctx.api, v.id); return s['/a2'] && s['/a3'] ? s : null; }, 180_000, 3000);
    const head = await snapshot(ctx.api, v.id);
    ctx.eq(head, sorted({ '/shared': 'v1', '/a1': 'a1', '/a2': 'a2', '/a3': 'a3' }), "B's newer /shared survives A's stale generation");
    await a.pull(D);
    ctx.eq(await a.out(`cat ${D}/shared`), 'v1', 'A sees it after a pull');

    // Phase 2: the report that ended the generation never reached the CP
    // (simulated), and the row still points at an old commit. vold no longer
    // holds that generation, so it must open the fallback at head, never a
    // device built from the stale commit. The volume is frozen first, so the
    // stop keeps no usable memory image and the start is a cold boot.
    // (A background commit holds its own short freeze; retry past it.)
    await a.sh(`printf pre > ${D}/pre && sync ${D} && for i in $(seq 1 50); do fsfreeze -f ${D} 2>/dev/null && exit 0; sleep 0.2; done; exit 1`);
    await ctx.api.lifecycle(a.id, 'stop');
    await ctx.waitState(a.id, 'stopped', 180_000);
    // The generation drains after the VM is gone; once its data is on the
    // head and the row parked, vold has retired it.
    await ctx.until('the generation drains', async () => (await snapshot(ctx.api, v.id))['/pre'] === 'pre', 120_000, 2000);
    const row = await ctx.until('A parks', async () => { const m = await ctx.api.sandboxMount(a.id, D); return m.state === 'parked' ? m : null; }, 120_000, 2000);
    await Bun.sleep(5000);
    const [old] = await db()`SELECT id FROM volume_commits WHERE volume_id = ${v.id} AND on_head ORDER BY seq ASC LIMIT 1 OFFSET 1`;
    await db()`UPDATE volume_mounts SET state = 'unflushed', base_commit_id = ${old.id}, mounted_commit_id = ${old.id}, last_commit_id = NULL,
      updated_at = now() WHERE id = ${row.id} AND unmounted_at IS NULL`;
    await guestWrite(b, `${D}/shared`, 'v2'); await b.commit(D);
    await ctx.api.lifecycle(a.id, 'start');
    await ctx.waitState(a.id, 'running', 180_000);
    const m3 = await ctx.waitMount(a.id, D, 'mounted', 60_000);
    ctx.log(`   stale reopen: generation ${row.generation} -> ${m3.generation}, mounted ${m3.mounted_commit_id}`);
    ctx.check(m3.generation > row.generation, 'the gone generation was replaced by the fallback');
    ctx.eq(await a.out(`cat ${D}/shared ${D}/a3 ${D}/pre`), 'v2a3pre', 'A boots on the head, not on the stale commit');
    await guestWrite(a, `${D}/a4`, 'a4'); await a.commit(D);
    const final = await snapshot(ctx.api, v.id);
    ctx.eq([final['/shared'], final['/a4']], ['v2', 'a4'], 'the newest /shared is kept');
  },
};

// ------------------------------------------------------------------ template without volume support
const NOVOL = { id: 'tpl_gvnovol', name: 'gv-novol', dir: '/var/platinum/data/templates/gv__gv-novol' };
const templateNoVol: Scenario = {
  id: 'rt-template-novol', title: 'template whose agent has no volume support: create fails fast with template_lacks_volume_support, then 409 up front',
  tags: ['guest', 'redteam'],
  async run(ctx) {
    const host = ctx.rig.hosts[0];
    // The seed image carries an in-VM agent from before volumes.
    await hostctl.sh(host.alias, `set -e
      d=${NOVOL.dir}; [ -f $d/rootfs.ext4 ] && exit 0
      mkdir -p $d; t=$d/rootfs.ext4.tmp
      cp --reflink=auto --sparse=always /var/platinum/gv-seed/ubuntu-rootfs.ext4 $t
      truncate -s 8G $t; e2fsck -fy $t >/dev/null || true; resize2fs $t >/dev/null 2>&1
      mv $t $d/rootfs.ext4`, 300_000);
    await db()`INSERT INTO templates (id, org_id, name, version, region, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, total_size_bytes, host_id)
      VALUES (${NOVOL.id}, NULL, ${NOVOL.name}, '1', 'eu-west', '/var/platinum/data/templates/_kernel/vmlinux', ${`${NOVOL.dir}/rootfs.ext4`}, 2, 1024, 4, 'ready', 1, ${host.id})
      ON CONFLICT (id) DO UPDATE SET host_id = EXCLUDED.host_id, state = 'ready', guest_caps = NULL, guest_caps_at = NULL`;
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/f', 'f');

    const t0 = performance.now();
    const created = await ctx.api.createSandbox({ template: NOVOL.name, cpu: 2, ram_mb: 1024, volumes: { [D]: { volume: v.name } } });
    ctx.defer(() => ctx.api.deleteSandbox(created.id));
    const end = await ctx.until('the create settles', async () => {
      const s = await ctx.api.getSandbox(created.id);
      return ['running', 'failed-start', 'failed', 'error'].includes(s.state) ? s : null;
    }, 180_000, 500);
    const ms = performance.now() - t0;
    ctx.metric('novol_create_fail_ms', ms);
    ctx.log(`   first create: ${end.state} in ${ms.toFixed(0)} ms: ${JSON.stringify(end).match(/[^"]*template_lacks_volume_support[^"]*/)?.[0]?.slice(0, 200)}`);
    ctx.check(end.state !== 'running', 'a sandbox created with a volume on this template never runs');
    ctx.check(/template_lacks_volume_support/.test(JSON.stringify(end)), 'the failure names template_lacks_volume_support');
    const [tpl] = await db()`SELECT guest_caps, guest_caps_at FROM templates WHERE id = ${NOVOL.id}`;
    ctx.check(Array.isArray(tpl?.guest_caps) && !tpl.guest_caps.includes('vol1') && tpl.guest_caps_at, `the template is recorded as lacking vol1 (${JSON.stringify(tpl?.guest_caps)})`);
    await ctx.until('its mount row ends', async () => (await ctx.api.volumeMounts(v.id)).mounts.length === 0, 60_000, 1000);

    const t1 = performance.now();
    await expectError(() => ctx.api.createSandbox({ template: NOVOL.name, cpu: 2, ram_mb: 1024, volumes: { [D]: { volume: v.name } } }), 409, 'template_lacks_volume_support');
    ctx.log(`   second create refused in ${(performance.now() - t1).toFixed(0)} ms`);
    const plain = await ctx.api.createSandbox({ template: NOVOL.name, cpu: 2, ram_mb: 1024 });
    ctx.defer(() => ctx.api.deleteSandbox(plain.id));
    await ctx.waitState(plain.id, 'running', 180_000);
    await expectError(() => ctx.api.attach(plain.id, D, { volume: v.name }), 409, 'template_lacks_volume_support');
    const reset = await ctx.admin.http.json('POST', `/internal/admin/vol/templates/${NOVOL.id}/guest-caps/reset`, { body: {} });
    ctx.eq(reset.guest_caps, null, 'admin reset forgets the observation');
    ctx.eq(await ctx.api.readText(v.id, '/f'), 'f', 'the volume is untouched');
  },
};

export const redteamScenarios: Scenario[] = [
  poisonedMerge, s3BlipMerges, expiredAfterSweep, craftedDirents, pauseFreezeFails, rebootUnflushed, staleGeneration, templateNoVol,
];
