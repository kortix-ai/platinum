// Drive mode, read-only mounts: a mount that only reads catches up with a
// writer on another host without ever taking an unchanged file away from a
// reader, and without waiting for the files and working directories held on it.
import { type Sandbox, type Scenario } from '../lib/harness';
import { guestWrite } from '../lib/util';

const SYNC_MS = 60_000;
const N = 200;       // dataset files the reader loops over
const ROUNDS = 10;   // writer commits while the reader runs
const cat = (s: Sandbox, p: string) => s.out(`cat ${p} 2>/dev/null || true`);

/** Guest pids whose cwd is dir, or that hold file open. */
const pidsWithCwd = (s: Sandbox, dir: string) =>
  s.out(`for p in /proc/[0-9]*; do [ "$(readlink $p/cwd 2>/dev/null)" = '${dir}' ] && echo \${p#/proc/}; done; true`);
const pidsHolding = (s: Sandbox, file: string) =>
  s.out(`for p in /proc/[0-9]*; do for f in $p/fd/*; do [ "$(readlink $f 2>/dev/null)" = '${file}' ] && echo \${p#/proc/} && break; done; done; true`);

const roCatchup: Scenario = {
  id: 'ro01-drive-ro-catchup',
  title: 'drive mode: a read-only mount catches up with no missing unchanged file, and a cwd or an open file on it does not block it',
  tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('st-ro', 'drive');
    const [w, r] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { '/data': { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { '/ro': { volume: v.name, read_only: true } as any } }),
    ]);
    await w.sh(`mkdir -p /data/ds && i=1; while [ $i -le ${N} ]; do echo "sample-$i" > /data/ds/f$i; i=$((i+1)); done; sync`);
    await w.commit('/data');
    await ctx.until('the read-only mount shows the dataset', async () => (await r.out('ls /ro/ds 2>/dev/null | wc -l')) === String(N), SYNC_MS, 1000);

    // 1. A dataloader re-reads files nobody changes while the writer commits.
    const reader = `ok=0; miss=0; end=$(( $(date +%s) + 40 )); while [ $(date +%s) -lt $end ]; do i=1; `
      + `while [ $i -le ${N} ]; do if cat /ro/ds/f$i > /dev/null 2>&1; then ok=$((ok+1)); else miss=$((miss+1)); fi; i=$((i+1)); done; `
      + `echo "$ok $miss" > /tmp/reader.n; done; echo "$ok $miss" > /tmp/reader.n; echo done > /tmp/reader.done`;
    await ctx.api.startProcess(r.id, reader, '/');
    for (let k = 1; k <= ROUNDS; k++) {
      await guestWrite(w, `/data/probe/p${k}.txt`, `probe ${k}`);
      await w.commit('/data');
      await Bun.sleep(2500);
    }
    await ctx.timed('ro_catchup_ms', () => ctx.until('the read-only mount sees the last probe', async () => (await cat(r, `/ro/probe/p${ROUNDS}.txt`)) === `probe ${ROUNDS}`, SYNC_MS, 500));
    await ctx.until('the reader finishes', async () => (await r.out('cat /tmp/reader.done 2>/dev/null || true')) === 'done', 90_000, 1000);
    const [ok, miss] = (await r.out('cat /tmp/reader.n')).split(' ').map(Number);
    ctx.log(`   reader: ${ok} reads, ${miss} failed`);
    ctx.check(ok > N * 5, `the reader ran (${ok} reads)`);
    ctx.eq(miss, 0, `no read of an unchanged file failed while the mount caught up (${miss} of ${ok + miss})`);

    // 2. A shell sitting in the mount and a process holding a file open.
    await ctx.api.startProcess(r.id, 'sleep 600', '/ro/ds');
    await ctx.api.startProcess(r.id, 'exec 3< /ro/ds/f1; sleep 600', '/');
    const cwdPid = (await ctx.until('a process sits in /ro/ds', async () => (await pidsWithCwd(r, '/ro/ds')).split('\n').filter(Boolean)[0], 20_000, 500))!;
    const fdPid = (await ctx.until('a process holds /ro/ds/f1 open', async () => (await pidsHolding(r, '/ro/ds/f1')).split('\n').filter(Boolean)[0], 20_000, 500))!;
    await w.sh('echo changed > /data/ds/f1 && echo held > /data/probe/held.txt && sync');
    await w.commit('/data');
    await ctx.timed('ro_catchup_held_ms', () => ctx.until('the read-only mount catches up while a cwd and an open file sit on it', async () => (await cat(r, '/ro/probe/held.txt')) === 'held', SYNC_MS, 500));
    ctx.eq(await cat(r, '/ro/ds/f1'), 'changed', 'a new open of the changed file reads the new version');
    ctx.eq(await r.out(`cat /proc/${fdPid}/fd/3`), 'sample-1', 'the open file still reads the version it opened');
    ctx.eq(await r.out(`cat /proc/${cwdPid}/cwd/../probe/held.txt`), 'held', 'the process in the mount sees the update through its cwd');
    const m = await ctx.api.sandboxMount(r.id, '/ro') as any;
    ctx.eq(m.state, 'mounted', 'the mount is mounted');
    ctx.check(!m.error, `the mount reports no error (${m.error})`);
    const wr = await r.sh('echo x > /ro/nope 2>&1', { allowFail: true });
    ctx.check(wr.exit_code !== 0, 'the read-only mount still refuses writes');
    // Guest root can remount the view read/write; what it writes stays in
    // this sandbox and never reaches the volume.
    await r.sh('mount -o remount,rw /ro 2>/dev/null && echo rogue > /ro/rogue.txt; mount -o remount,ro /ro 2>/dev/null; true');
    await w.sh('echo last > /data/probe/last.txt && sync');
    await w.commit('/data');
    await ctx.until('the read-only mount catches up once more', async () => (await cat(r, '/ro/probe/last.txt')) === 'last', SYNC_MS, 500);
    ctx.check(!(await ctx.api.stat(v.id, '/rogue.txt').catch(() => null)), 'nothing written through the read-only mount reaches the volume');
  },
};

const roStopStart: Scenario = {
  id: 'ro02-drive-ro-stop-start',
  title: 'drive mode: a read-only mount that caught up comes back from a stop with its processes, its files and its catch-up',
  tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('st-ro2', 'drive');
    const [w, r] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { '/data': { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { '/ro': { volume: v.name, read_only: true } as any } }),
    ]);
    await w.sh('mkdir -p /data/d && for i in 1 2 3 4 5; do head -c 200000 /dev/urandom > /data/d/f$i; done; sync');
    await w.commit('/data');
    const sums = (s: Sandbox, dir: string) => s.out(`cd ${dir}/d 2>/dev/null && sha256sum f1 f2 f3 f4 f5 | cut -c1-16 | tr '\\n' ' ' || true`);
    const want = await sums(w, '/data');
    await ctx.until('the read-only mount caught up', async () => (await sums(r, '/ro')) === want, SYNC_MS, 1000);
    await ctx.api.startProcess(r.id, 'sleep 900', '/ro/d');
    const pid = (await ctx.until('a process sits in /ro/d', async () => (await pidsWithCwd(r, '/ro/d')).split('\n').filter(Boolean)[0], 20_000, 500))!;

    await ctx.api.lifecycle(r.id, 'stop'); await ctx.waitState(r.id, 'stopped', 120_000);
    await w.sh('echo while-stopped > /data/d/after.txt && head -c 100000 /dev/urandom > /data/d/f2 && sync');
    await w.commit('/data');
    await ctx.api.lifecycle(r.id, 'start'); await ctx.waitState(r.id, 'running', 120_000);
    ctx.eq(await r.out(`test -d /proc/${pid} && echo alive || echo gone`), 'alive', 'the process in the mount came back with the memory image');
    const want2 = await sums(w, '/data');
    await ctx.until('the resumed read-only mount catches up', async () => (await cat(r, '/ro/d/after.txt')) === 'while-stopped' && (await sums(r, '/ro')) === want2, SYNC_MS, 1000);
    ctx.eq(await r.out(`cat /proc/${pid}/cwd/after.txt`), 'while-stopped', 'the resumed process sees the catch-up through its cwd');
    const m = await ctx.api.sandboxMount(r.id, '/ro') as any;
    ctx.eq(m.state, 'mounted', 'the mount is mounted');
    ctx.check(!m.error, `the mount reports no error (${m.error})`);
    const wr = await r.sh('echo x > /ro/d/nope 2>&1', { allowFail: true });
    ctx.check(wr.exit_code !== 0, 'the read-only mount still refuses writes');
  },
};

export const driveRoScenarios: Scenario[] = [roCatchup, roStopStart];
