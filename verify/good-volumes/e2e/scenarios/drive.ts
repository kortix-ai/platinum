// Drive mode: mounts stay in step on their own. No pull anywhere below.
import { type Scenario } from '../lib/harness';
import { guestWrite, snapshot } from '../lib/util';
import { driveMergeScenarios } from './drive-merge';

const D = '/data';
const SYNC_MS = 45_000;

const drive: Scenario = {
  id: 'd01-drive-sync', title: 'drive mode: two hosts stay in step with no pull, open files never block, conflicts keep both', tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('drive', 'drive');
    ctx.eq((await ctx.api.getVolume(v.id) as any).sync_mode, 'drive', 'the volume is in drive mode');
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    // A shell sitting in the mount on each side: a git-mode pull refuses this.
    await a.sh(`cd ${D} && (nohup sleep 900 >/dev/null 2>&1 &)`);
    await b.sh(`cd ${D} && (nohup sleep 900 >/dev/null 2>&1 &)`);
    const cat = (s: typeof a, p: string) => s.out(`cat ${D}/${p} 2>/dev/null || true`);

    // A → B and B → A, pushed by sync and pulled by nothing.
    await guestWrite(a, `${D}/from-a.txt`, 'hello from a');
    await a.sh('sync');
    await ctx.timed('a_to_b_ms', () => ctx.until('B sees A\'s file', async () => (await cat(b, 'from-a.txt')) === 'hello from a', SYNC_MS, 500));
    await guestWrite(b, `${D}/dir/from-b.txt`, 'hello from b');
    await b.sh('sync');
    await ctx.timed('b_to_a_ms', () => ctx.until('A sees B\'s file', async () => (await cat(a, 'dir/from-b.txt')) === 'hello from b', SYNC_MS, 500));

    // An edit to a synced file goes back the other way.
    await guestWrite(b, `${D}/from-a.txt`, 'edited by b');
    await b.sh('sync');
    await ctx.until('A sees B\'s edit', async () => (await cat(a, 'from-a.txt')) === 'edited by b', SYNC_MS, 500);

    // Both change one file before either commits: both versions survive.
    await Promise.all([guestWrite(a, `${D}/same.txt`, 'A-version'), guestWrite(b, `${D}/same.txt`, 'B-version')]);
    await a.commit(D);
    await b.commit(D);
    const settled = async (s: typeof a) => {
      const out = await s.out(`cd ${D} && for f in same*.txt; do printf '%s=%s\\n' "$f" "$(cat "$f")"; done`);
      const lines = out.split('\n').filter(Boolean).sort();
      return lines.length === 2 ? lines : null;
    };
    const la = await ctx.until('A holds both versions', () => settled(a), SYNC_MS, 500);
    const lb = await ctx.until('B holds both versions', () => settled(b), SYNC_MS, 500);
    ctx.eq(la.join('|'), lb.join('|'), 'both sandboxes show the same two files');
    // Last write wins: the newer of the two writes keeps the path, the other is the copy.
    const kept = la.find((l) => l.startsWith('same.txt='))?.split('=')[1];
    const other = kept === 'A-version' ? 'B-version' : 'A-version';
    ctx.check(kept === 'A-version' || kept === 'B-version', `one version keeps the path (${la})`);
    ctx.check(la.some((l) => new RegExp(`^same \\(conflict .+\\)\\.txt=${other}$`).test(l)), `the other is kept as a conflict copy (${la})`);

    // A delete propagates.
    await a.sh(`rm ${D}/dir/from-b.txt && sync`);
    await ctx.until('B loses the deleted file', async () => (await b.out(`test -e ${D}/dir/from-b.txt && echo yes || echo no`)) === 'no', SYNC_MS, 500);

    // Quiet afterwards: synced copies are not re-sent, so head stops moving.
    await Bun.sleep(15_000);
    const h1 = (await ctx.api.getVolume(v.id)).head_commit_id;
    await Bun.sleep(20_000);
    const h2 = (await ctx.api.getVolume(v.id)).head_commit_id;
    ctx.eq(h2, h1, 'no echo: head is still once nobody writes');
    const snap = await snapshot(ctx.api, v.id);
    const conflicts = Object.keys(snap).filter((p) => p.includes('(conflict'));
    ctx.eq(conflicts.length, 1, `exactly one conflict copy in the volume (${conflicts})`);
    ctx.eq(snap['/from-a.txt'], 'edited by b', 'the volume holds the latest edit');
    ctx.check(!('/dir/from-b.txt' in snap), 'the deleted file is gone from the volume');
  },
};

export const driveScenarios: Scenario[] = [drive, ...driveMergeScenarios];
