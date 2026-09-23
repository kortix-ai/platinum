// Contract section 15, item 11. Each case needs a fault on a host (lib/hostctl);
// until that is wired they report SKIP naming the fault, never PASS.
import { hostctl } from '../lib/hostctl';
import type { Scenario } from '../lib/harness';
import { replayAndCompare } from '../lib/replay';
import { bytes, guestWrite, MiB, snapshot } from '../lib/util';

const D = '/data';

export const chaosScenarios: Scenario[] = [
  {
    id: 'c11a-kill-agent-upload', title: 'kill host-agent mid-upload: same commitId completes, no duplicate', tags: ['chaos', 'guest'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
      await s.sh(`dd if=/dev/urandom of=${D}/big bs=1M count=512 status=none`);
      const commit = s.commit(D).catch((e) => e);
      await hostctl.awaitLog(ctx.rig.hosts[0].alias, /vold.*upload/i, 10_000);
      await hostctl.killAgent(ctx.rig.hosts[0].alias);
      const r = await commit;
      const hist = await ctx.api.history(v.id, { limit: 50, include_side: true });
      ctx.eq(hist.commits.filter((c) => c.author.mount_id && c.kind !== 'init').length, 1, 'exactly one commit row for the interrupted commit');
      ctx.check(!(r instanceof Error) || (await ctx.api.stat(v.id, '/big')).size === 512 * MiB, 'the commit finished after the agent came back');
    },
  },
  {
    id: 'c11b-kill-agent-merge', title: 'kill the gateway host-agent mid-merge: merge reruns idempotently', tags: ['chaos', 'multi-host', 'guest'], minHosts: 2,
    async run(ctx) {
      const v = await ctx.volume();
      const [a, b] = await Promise.all([0, 1].map((h) => ctx.sandbox({ host: h, volumes: { [D]: { volume: v.name } } })));
      await guestWrite(b, `${D}/b`, 'b'); const rb = await b.commit(D);
      await guestWrite(a, `${D}/a`, 'a');
      const pending = a.commit(D);
      await hostctl.awaitLog(ctx.rig.hosts[0].alias, /merge/i, 10_000);
      await hostctl.killAgent(ctx.rig.hosts[0].alias);
      const ra = await pending;
      const authored = new Map([[rb.commit_id, { writes: new Map([['/b', 'b']]), deletes: new Set<string>() }], [ra.commit_id, { writes: new Map([['/a', 'a']]), deletes: new Set<string>() }]]);
      const r = await replayAndCompare(ctx.api, v.id, authored);
      ctx.eq(r.got, r.want, 'head equals the model after the merge rerun'); ctx.eq(r.lost, [], 'nothing lost');
    },
  },
  {
    id: 'c11c-s3-blackout', title: 'block S3 for 60 s: commits stall then succeed, the guest never blocks', tags: ['chaos', 'guest', 'slow'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
      const outage = hostctl.blockS3(ctx.rig.hosts[0].alias, 60_000);
      const t = performance.now();
      await s.sh(`dd if=/dev/zero of=${D}/during bs=1M count=64 conv=fsync status=none`);
      ctx.check(performance.now() - t < 10_000, 'guest writes do not block on S3');
      const r = await s.commit(D).catch((e) => e);
      ctx.check(r?.code === 'commit_failed' || r?.commit_id, 'commit either retries through or reports commit_failed (retryable)');
      await outage;
      await ctx.until('commit lands after S3 returns', () => ctx.api.stat(v.id, '/during').catch(() => null), 120_000, 2000);
    },
  },
  {
    id: 'c11d-hard-reset', title: 'hard-reset a host with dirty data: volume = last commit, mount lost', tags: ['chaos', 'guest', 'slow'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } }, keep: true });
      await guestWrite(s, `${D}/committed`, 'yes'); await s.commit(D);
      await guestWrite(s, `${D}/dirty`, 'lost');
      await hostctl.hardReset(ctx.rig.hosts[0].alias);
      ctx.eq(await snapshot(ctx.api, v.id), { '/committed': 'yes' }, 'volume equals its last commit');
      const m = (await ctx.api.volumeMounts(v.id)).mounts[0];
      ctx.eq(m?.state, 'lost', 'mount marked lost');
    },
  },
  {
    id: 'c11e-kill-vold-backend', title: 'kill vold\'s ublk backend under IO: recovery, guest sees only latency', tags: ['chaos', 'guest'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
      const m = (await ctx.api.sandboxMounts(s.id)).mounts[0];
      const io = s.sh(`for i in $(seq 1 200); do dd if=/dev/urandom of=${D}/f$i bs=64k count=16 conv=fsync status=none || exit 9; done; sha256sum ${D}/f* | sha256sum`, { timeoutMs: 180_000 });
      await Bun.sleep(1000);
      await hostctl.killVoldBackend(ctx.rig.hosts[0].alias, m.id);
      const r = await io;
      ctx.eq(r.exit_code, 0, 'every guest write succeeded across the backend restart');
      const dmesg = await s.sh('dmesg | grep -iE "I/O error|blk_update_request" | head -3', { allowFail: true });
      ctx.eq(dmesg.stdout.trim(), '', 'no guest I/O errors');
    },
  },
  {
    id: 'c11f-gc-during-commit', title: 'GC sweep during an in-flight commit: no missing block on read-back', tags: ['chaos', 'guest'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
      const data = bytes(3, 32 * MiB);
      await ctx.api.write(v.id, '/seed.bin', data);
      await s.pull(D);
      await s.sh(`cp ${D}/seed.bin ${D}/copy.bin`);
      const commit = s.commit(D);
      await hostctl.awaitLog(ctx.rig.hosts[0].alias, /PutBlock|upload/i, 10_000);
      await ctx.admin.http.json('POST', '/internal/admin/vol/gc/run', { body: { org_id: ctx.rig.orgId } });
      await commit;
      const back = await ctx.api.read(v.id, '/copy.bin');
      ctx.eq(back.body.length, data.length, 'read-back after GC is complete');
    },
  },
];
