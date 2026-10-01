// Contract section 15, item 12: the design doc's Numbers targets that a single
// driver can measure. Throughput under concurrency (API mix, commit storm,
// mount storm) lives in ../k6. Bars are p50/p99 in ms unless noted.
import type { Scenario } from '../lib/harness';
import { ensureGuestTool, guestWrite, upload } from '../lib/util';

const D = '/data';
const N = Number(process.env.GV_PERF_N ?? 20);

export const perfScenarios: Scenario[] = [
  {
    id: 'c12a-api-latency', title: 'volume create < 300 ms, put 1 KB 250/1000, get 1 KB 40/150, listdir 1000 60/250', tags: ['perf', 'api'],
    async run(ctx) {
      for (let i = 0; i < Math.min(N, 10); i++) {
        const v = await ctx.timed('create_ms', () => ctx.api.createVolume(ctx.name(`p${i}`)));
        await ctx.api.deleteVolume(v.id, true);
      }
      const v = await ctx.volume();
      for (let i = 0; i < N; i++) await ctx.timed('put_1k_ms', () => ctx.api.write(v.id, `/k/${i}`, 'x'.repeat(1024)));
      for (let i = 0; i < N; i++) await ctx.timed('get_1k_ms', () => ctx.api.read(v.id, `/k/${i % 5}`));
      const files = Array.from({ length: 1000 }, (_, i) => ({ path: `/ls/f${i}`, data: new Uint8Array([i & 0xff]) }));
      await upload(ctx.api, v.id, files);
      for (let i = 0; i < N; i++) await ctx.timed('listdir_1000_ms', () => ctx.api.ls(v.id, '/ls', { limit: 1000 }));
      ctx.bar('create_ms', 50, 300);
      ctx.bar('put_1k_ms', 50, 250); ctx.bar('put_1k_ms', 99, 1000);
      ctx.bar('get_1k_ms', 50, 40); ctx.bar('get_1k_ms', 99, 150);
      ctx.bar('listdir_1000_ms', 50, 60); ctx.bar('listdir_1000_ms', 99, 250);
    },
  },
  {
    id: 'c12b-mount-commit-pull', title: 'attach < 1.5 s, small commit 250/1000, noop commit 5, noop pull 150/500', tags: ['perf', 'guest'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0 });
      for (let i = 0; i < 5; i++) {
        await ctx.timed('attach_ms', () => ctx.api.attach(s.id, `/m${i}`, { volume: v.name }));
        await ctx.api.detach(s.id, `/m${i}`, false);
      }
      await ctx.api.attach(s.id, D, { volume: v.name });
      for (let i = 0; i < N; i++) {
        await guestWrite(s, `${D}/small${i}`, `v${i}`);
        await ctx.timed('commit_small_ms', () => s.commit(D));
      }
      for (let i = 0; i < N; i++) await ctx.timed('commit_noop_ms', () => s.commit(D));
      for (let i = 0; i < N; i++) await ctx.timed('pull_noop_ms', () => s.pull(D));
      ctx.bar('attach_ms', 50, 1500); ctx.bar('attach_ms', 99, 4000);
      ctx.bar('commit_small_ms', 50, 250); ctx.bar('commit_small_ms', 99, 1000);
      ctx.bar('commit_noop_ms', 50, 5 + 60 /* API round trip from the driver */);
      ctx.bar('pull_noop_ms', 50, 150); ctx.bar('pull_noop_ms', 99, 500);
    },
  },
  {
    id: 'c12c-in-vm-io', title: 'in-VM fio: warm seq >= 1.5 GB/s, cold seq >= 300 MB/s, 4k fsync <= 1.5/5 ms, untar 19k <= 1.5 s', tags: ['perf', 'guest', 'slow'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } }, ramMb: 4096, cpu: 4 });
      const haveFio = await ensureGuestTool(s, 'fio');
      if (haveFio) {
        const fio = async (name: string, args: string) => {
          const r = await s.sh(`cd ${D} && fio --name=${name} --output-format=json ${args}`, { timeoutMs: 300_000 });
          return JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))).jobs[0];
        };
        const w = await fio('seqw', '--rw=write --bs=1M --size=2G --iodepth=16 --ioengine=libaio --direct=1 --end_fsync=1');
        const bw = w.write.bw_bytes / 1e9; ctx.log(`   warm seq write ${bw.toFixed(2)} GB/s`); ctx.check(bw >= 1.5, `warm seq write ${bw.toFixed(2)} GB/s >= 1.5`);
        const r = await fio('seqr', '--rw=read --bs=1M --size=2G --iodepth=16 --ioengine=libaio --direct=1');
        const rbw = r.read.bw_bytes / 1e9; ctx.log(`   warm seq read ${rbw.toFixed(2)} GB/s`); ctx.check(rbw >= 1.5, `warm seq read >= 1.5 GB/s`);
        const f = await fio('fsync', '--rw=randwrite --bs=4k --size=64M --iodepth=1 --ioengine=sync --fsync=1 --runtime=20 --time_based');
        const p50 = f.sync.lat_ns.percentile['50.000000'] / 1e6, p99 = f.sync.lat_ns.percentile['99.000000'] / 1e6;
        ctx.log(`   4k fsync p50 ${p50.toFixed(2)} ms p99 ${p99.toFixed(2)} ms`);
        ctx.check(p50 <= 1.5 && p99 <= 5, '4k fsync within bars');
        // Cold: commit, then read on a fresh mount on another host (L1 empty there).
        await s.commit(D);
        const cold = await ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name, read_only: true } } });
        if (await ensureGuestTool(cold, 'fio')) {
          const c = await cold.sh(`cd ${D} && fio --name=seqw --output-format=json --rw=read --bs=1M --size=2G --iodepth=16 --ioengine=libaio --direct=1 --readonly`, { timeoutMs: 300_000 });
          const cbw = JSON.parse(c.stdout.slice(c.stdout.indexOf('{'))).jobs[0].read.bw_bytes / 1e6;
          ctx.log(`   cold seq read ${cbw.toFixed(0)} MB/s`); ctx.check(cbw >= 300, 'cold seq read >= 300 MB/s');
        }
      } else ctx.log('   fio unavailable in the guest (no egress?); bake it into gv-base');
      // Untar 19k small files (~380 MB), then commit it.
      await s.sh(`mkdir -p /tmp/src && cd /tmp/src && for d in $(seq 1 19); do mkdir -p d$d; for f in $(seq 1 1000); do head -c 20000 /dev/urandom > d$d/f$f; done; done && tar cf /tmp/src.tar -C /tmp/src .`, { timeoutMs: 300_000 });
      const t = await s.out(`s=$(date +%s%N); mkdir -p ${D}/untar && tar xf /tmp/src.tar -C ${D}/untar && sync ${D}; e=$(date +%s%N); echo $(( (e-s)/1000000 ))`);
      ctx.metric('untar_19k_ms', Number(t)); ctx.bar('untar_19k_ms', 50, 1500);
      await ctx.timed('commit_19k_ms', () => s.commit(D)); ctx.bar('commit_19k_ms', 50, 2000);
    },
  },
];
