// Contract section 15, item 11. Each case needs a fault on a host (lib/hostctl);
// until that is wired they report SKIP naming the fault, never PASS.
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostctl } from '../lib/hostctl';
import { Skip, type Scenario } from '../lib/harness';
import { replayAndCompare } from '../lib/replay';
import { Platinum } from '../../../../packages/sdk-ts/src/index';
import { bytes, guestWrite, MiB, sha256, snapshot, uploadGenerated } from '../lib/util';

const D = '/data';

export const chaosScenarios: Scenario[] = [
  {
    id: 'c11a-kill-agent-upload', title: 'kill host-agent mid-upload: same commitId completes, no duplicate', tags: ['chaos', 'guest'],
    async run(ctx) {
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } });
      // Whichever commit uploads the data (a flush commit during the write or
      // the explicit one after it), the agent dies while it is uploading.
      const uploading = hostctl.awaitLog(ctx.rig.hosts[0].alias, /uploading [0-9]+ dirty blocks/, 60_000);
      await Bun.sleep(1500); // the journal follower is attached
      await s.sh(`dd if=/dev/urandom of=${D}/big bs=1M count=512 status=none`);
      const want = await s.out(`sha256sum ${D}/big | cut -c1-64`);
      await uploading;
      await hostctl.killAgent(ctx.rig.hosts[0].alias);
      const r = await s.commit(D).catch((e) => e);
      ctx.log(`   commit across the agent kill: ${r instanceof Error ? String(r).slice(0, 160) : `${r.outcome} ${r.commit_id}`}`);
      // The upload runs in the volume daemon, which the agent kill leaves
      // alone: the same epoch finishes under its own commit id.
      await ctx.until('the interrupted commit lands', async () => (await ctx.api.stat(v.id, '/big').catch(() => null))?.size === 512 * MiB, 120_000, 1000);
      // Checked from a reader on the other host: 512 MiB through the driver's
      // link would take minutes on the rig.
      const reader = await ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name, read_only: true } } });
      ctx.eq(await reader.out(`sha256sum ${D}/big | cut -c1-64`), want, 'the committed file is complete');
      const hist = await ctx.api.history(v.id, { limit: 50, include_side: true });
      const ids = hist.commits.map((c) => c.id);
      ctx.eq(new Set(ids).size, ids.length, 'no commit recorded twice');
      if (!(r instanceof Error)) ctx.check(ids.includes(r.commit_id), 'the answered commit is in the history');
      ctx.eq((await ctx.api.sandboxMount(s.id, D)).state, 'mounted', 'the mount is not left unflushed');
    },
  },
  {
    id: 'c11b-kill-agent-merge', title: 'kill the gateway host-agent mid-merge: merge reruns idempotently', tags: ['chaos', 'multi-host', 'guest'], minHosts: 2,
    async run(ctx) {
      const v = await ctx.volume();
      const [a, b] = await Promise.all([0, 1].map((h) => ctx.sandbox({ host: h, volumes: { [D]: { volume: v.name } } })));
      await guestWrite(b, `${D}/b`, 'b'); const rb = await b.commit(D);
      await guestWrite(a, `${D}/a`, 'a');
      // The merge runs on the volume's gateway host, whichever that is.
      const gw = Promise.any(ctx.rig.hosts.slice(0, 2).map((h) => hostctl.awaitLog(h.alias, /op=volume\.gateway\.merge/, 15_000).then(() => h.alias)));
      await Bun.sleep(1500); // the journal followers are attached
      const pending = a.commit(D);
      await hostctl.killAgent(await gw);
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
      let blocked!: () => void;
      const installed = new Promise<void>((r) => { blocked = r; });
      const outage = hostctl.blockS3(ctx.rig.hosts[0].alias, 60_000, blocked);
      await installed;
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
      // Skip before any fault: a skip after the S3 drop left it in place for
      // ten minutes and failed the scenarios that followed on that host.
      if (process.env.GV_CHAOS_REBOOT !== '1') throw new Skip(`hard reset reboots ${ctx.rig.hosts[0].alias}; run with GV_CHAOS_REBOOT=1`);
      const v = await ctx.volume();
      const s = await ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } }, keep: true });
      await guestWrite(s, `${D}/committed`, 'yes'); await s.commit(D);
      // S3 goes dark before the dirty write, or a flush commit (the journal's
      // 5 s tick, or the write's own sync) may carry it before the reset.
      let blocked!: () => void;
      const installed = new Promise<void>((r) => { blocked = r; });
      void hostctl.blockS3(ctx.rig.hosts[0].alias, 600_000, blocked).catch(() => {}); // the reboot clears the rule
      await installed;
      await guestWrite(s, `${D}/dirty`, 'lost');
      await hostctl.hardReset(ctx.rig.hosts[0].alias);
      ctx.eq(await snapshot(ctx.api, v.id), { '/committed': 'yes' }, 'volume equals its last commit');
      const m = await ctx.until('mount marked lost', async () => (await ctx.api.volumeMounts(v.id)).mounts.find((x) => x.state === 'lost'), 120_000, 2000);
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
      const uploading = hostctl.awaitLog(ctx.rig.hosts[0].alias, /uploading [0-9]+ dirty blocks/, 30_000);
      await Bun.sleep(1500); // the journal follower is attached
      await s.sh(`cp ${D}/seed.bin ${D}/copy.bin && sync ${D}/copy.bin`);
      const commit = s.commit(D);
      await uploading;
      const gc = await ctx.admin.http.json('POST', '/internal/admin/vol/gc/run', { body: { wait: true, org_id: ctx.rig.orgId }, timeoutMs: 600_000 });
      ctx.log(`   gc during the commit: ${JSON.stringify(gc).slice(0, 300)}`);
      await commit;
      const back = await ctx.api.read(v.id, '/copy.bin');
      ctx.eq(back.body.length, data.length, 'read-back after GC is complete');
    },
  },
  {
    id: 'c11g-download-truncation', title: 'kill the gateway host-agent mid-download: a short body is always detectable, and the SDK resumes to the exact file', tags: ['chaos'],
    async run(ctx) {
      const v = await ctx.volume();
      const blocks = 48;
      const size = blocks * MiB;
      await uploadGenerated(ctx.api, v.id, '/big', 7100, blocks);
      const h = createHash('sha256');
      for (let i = 0; i < blocks; i++) h.update(bytes(7100 + i, MiB));
      const want = h.digest('hex');
      // The gateway is whichever host serves the volume: restart every agent.
      const aliases = [...new Set(ctx.rig.hosts.map((x) => x.alias))];
      const killAll = () => Promise.all(aliases.map((a) => hostctl.killAgent(a)));

      // The body is streamed chunked (no Content-Length), so the length is
      // declared in a header, and a body the gateway cannot finish must end
      // without the last chunk. curl, which honours that framing, reads at
      // ~4 MiB/s so the gateway is still mid-body when its agent dies: it
      // either gets the exact file or reports the transfer as failed.
      const head = await ctx.api.http.fetch('GET', `/v1/volumes/${v.id}/files/content`, { query: { path: '/big' } });
      ctx.eq(head.headers.get('x-pt-content-length'), String(size), 'the exact length is declared');
      await head.body?.cancel();
      const out = join(tmpdir(), `c11g-${v.id}`);
      const curl = Bun.spawn(['curl', '-sS', '-o', out, '--limit-rate', '4M', '-w', '%{size_download}',
        '-H', `authorization: Bearer ${ctx.rig.apiKey}`, `${ctx.rig.cp}/v1/volumes/${v.id}/files/content?path=/big`], { stdout: 'pipe', stderr: 'pipe' });
      await Bun.sleep(1000);
      await killAll();
      const exit = await curl.exited;
      const got = Number(await new Response(curl.stdout).text());
      ctx.log(`   curl across the kill: exit ${exit} after ${got} bytes`);
      if (exit === 0) {
        ctx.eq(got, size, 'a transfer curl calls complete is the whole file');
        ctx.eq(sha256(readFileSync(out)), want, 'and byte-exact');
      } else ctx.check(got < size, 'a failed transfer is a short one');
      rmSync(out, { force: true });

      // The SDK checks the declared length (some runtimes end a body with a
      // missing last chunk as if it were complete) and resumes at the same
      // commit across the kill: it returns the exact file.
      const ranges: string[] = [];
      const pt = new Platinum({
        token: ctx.rig.apiKey, apiUrl: ctx.rig.cp, timeoutMs: 300_000,
        fetch: ((url: any, init?: any) => {
          const r = new Headers(init?.headers).get('range');
          if (String(url).includes('/files/content') && r) ranges.push(r);
          return fetch(url, init);
        }) as typeof fetch,
      });
      const vol = await pt.volumes.get(v.id);
      const reading = vol.files.read('/big');
      const kill2 = Bun.sleep(1000).then(killAll);
      const sh = createHash('sha256');
      let sgot = 0;
      for await (const c of (await reading) as unknown as AsyncIterable<Uint8Array>) {
        sh.update(c); sgot += c.length;
        await Bun.sleep(c.length / (4 * MiB) * 1000);
      }
      await kill2;
      ctx.log(`   SDK read across the kill: ${sgot} bytes, resumed with ${ranges.length ? ranges.join(', ') : 'no range request'}`);
      ctx.eq(sgot, size, 'the SDK read is the whole file');
      ctx.eq(sh.digest('hex'), want, 'and byte-exact');
    },
  },
];
