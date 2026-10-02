// Drive mode beyond the happy path: subdir and read-only mounts, the agent
// killed mid-sync, and a sandbox stopped while others write. No pull below.
import { type Scenario, type Sandbox } from '../lib/harness';
import { hostctl } from '../lib/hostctl';
import { guestWrite, snapshot } from '../lib/util';
import { drive3Scenarios } from './drive3';

const SYNC_MS = 60_000;
const cat = (s: Sandbox, p: string) => s.out(`cat ${p} 2>/dev/null || true`);

/** Every line `who-i` for i in 1..n is somewhere in the volume. */
async function missingLines(ctx: any, vol: string, who: string, n: number) {
  const snap = await snapshot(ctx.api, vol);
  const all = new Set(Object.values(snap).join('\n').split('\n'));
  return Array.from({ length: n }, (_, i) => `${who}-${i + 1}`).filter((t) => !all.has(t));
}

const subdirRo: Scenario = {
  id: 'd02-drive-subdir-ro', title: 'drive mode: a subdir mount and a read-only mount stay in step with a whole-volume writer', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('d02', 'drive');
    await ctx.api.write(v.id, '/users/b/seed.txt', 'seed');
    const [a, b, c] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { '/data': { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { '/home/b': { volume: v.name, subdir: '/users/b' } as any } }),
      ctx.sandbox({ host: 1, volumes: { '/ro': { volume: v.name, read_only: true } as any } }),
    ]);
    ctx.eq(await cat(b, '/home/b/seed.txt'), 'seed', 'the subdir mount shows its folder');
    await guestWrite(a, '/data/users/b/from-a.txt', 'a wrote this'); await a.sh('sync');
    await ctx.until('the subdir mount sees the whole-volume write', async () => (await cat(b, '/home/b/from-a.txt')) === 'a wrote this', SYNC_MS, 500);
    await guestWrite(b, '/home/b/from-b.txt', 'b wrote this'); await b.sh('sync');
    await ctx.until('the whole-volume mount sees the subdir write', async () => (await cat(a, '/data/users/b/from-b.txt')) === 'b wrote this', SYNC_MS, 500);
    ctx.check(!(await a.out('ls /data')).split('\n').includes('from-b.txt'), 'the subdir write lands inside its folder only');
    await ctx.until('the read-only mount catches up', async () => (await cat(c, '/ro/users/b/from-b.txt')) === 'b wrote this', SYNC_MS, 1000);
    const ro = await c.sh('echo x > /ro/nope 2>&1', { allowFail: true });
    ctx.check(ro.exit_code !== 0, 'the read-only mount still refuses writes');
  },
};

const agentKill: Scenario = {
  id: 'd03-drive-agent-kill', title: 'drive mode: the host agent is killed on both hosts while two sandboxes append; nothing is lost', tags: ['multi-host', 'guest', 'chaos'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('d03', 'drive');
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { '/d': { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { '/d': { volume: v.name } } }),
    ]);
    // Managed processes: they outlive the agent (an exec's stream does not).
    const loop = (who: string) => `i=0; end=$(( $(date +%s) + 45 )); while [ $(date +%s) -lt $end ]; do i=$((i+1)); echo "${who}-$i" >> /d/${who}.log; echo "${who}-$i" >> /d/shared.log; echo $i > /tmp/${who}.n; sleep 0.1; done; echo done > /tmp/${who}.done`;
    await Promise.all([ctx.api.startProcess(a.id, loop('A')), ctx.api.startProcess(b.id, loop('B'))]);
    await Bun.sleep(10_000); await hostctl.killAgent(ctx.rig.hosts[1].alias);
    await Bun.sleep(10_000); await hostctl.killAgent(ctx.rig.hosts[0].alias);
    await ctx.until('both loops finish', async () => (await a.out('cat /tmp/A.done 2>/dev/null')) === 'done' && (await b.out('cat /tmp/B.done 2>/dev/null')) === 'done', 120_000, 2000);
    const n = { A: Number(await a.out('cat /tmp/A.n')), B: Number(await b.out('cat /tmp/B.n')) };
    await Promise.all([a.sh('sync'), b.sh('sync')]);
    const tree = (s: Sandbox) => s.out(`cd /d && for f in $(ls | sort); do echo "$f $(sha256sum < "$f" | cut -c1-12)"; done`);
    await ctx.until('both sandboxes converge after the kills', async () => (await tree(a)) === (await tree(b)), 120_000, 2000);
    ctx.eq(await missingLines(ctx, v.id, 'A', n.A), [], `all ${n.A} of A's lines are in the volume`);
    ctx.eq(await missingLines(ctx, v.id, 'B', n.B), [], `all ${n.B} of B's lines are in the volume`);
  },
};

const stopStart: Scenario = {
  id: 'd04-drive-stop-start', title: 'drive mode: a sandbox stopped while others write comes back with everything', tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('d04', 'drive');
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { '/d': { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { '/d': { volume: v.name } } }),
    ]);
    await guestWrite(b, '/d/before-stop.txt', 'b before stop');
    await ctx.api.lifecycle(b.id, 'stop'); await ctx.waitState(b.id, 'stopped', 120_000);
    ctx.eq(await ctx.api.readText(v.id, '/before-stop.txt'), 'b before stop', 'the stop kept B\'s last write');
    await guestWrite(a, '/d/while-stopped.txt', 'a while b was stopped'); await a.sh('sync');
    await ctx.until('the volume has A\'s write', () => ctx.api.stat(v.id, '/while-stopped.txt').catch(() => null), SYNC_MS, 1000);
    await ctx.api.lifecycle(b.id, 'start'); await ctx.waitState(b.id, 'running', 120_000);
    await ctx.until('B comes back with A\'s write', async () => (await cat(b, '/d/while-stopped.txt')) === 'a while b was stopped', SYNC_MS, 1000);
    await guestWrite(b, '/d/after-start.txt', 'b after start'); await b.sh('sync');
    await ctx.until('A sees B again', async () => (await cat(a, '/d/after-start.txt')) === 'b after start', SYNC_MS, 1000);
  },
};

export const drive2Scenarios: Scenario[] = [subdirRo, agentKill, stopStart, ...drive3Scenarios];
