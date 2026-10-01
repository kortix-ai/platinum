// Contract section 15, item 14: history and head are recoverable from S3 alone.
// This checks the part the harness can prove read-only: every commit the API
// lists has a commit.json, and "the onHead commit with the highest seq" is the
// API's head. The destructive half (drop the volume's PG rows in a scratch DB,
// rebuild, compare listings) needs the CP's rebuild tool and runs against a
// copy of the rig DB, never pt_good_volumes itself.
import { Skip, type Scenario } from '../lib/harness';
import { listKeys, s3 } from '../lib/util';

export const rebuildScenarios: Scenario[] = [
  {
    id: 'c14-rebuild-from-s3', title: 'commit.json per commit; S3 head rule = API head', tags: ['api'],
    async run(ctx) {
      if (!ctx.rig.s3.accessKey) throw new Skip('no S3 credentials in .rig.env');
      const v = await ctx.volume();
      for (let i = 0; i < 4; i++) await ctx.api.write(v.id, `/f${i % 2}`, `v${i}`);
      const vol = await ctx.api.getVolume(v.id);
      const prefix = `${ctx.rig.s3.prefix}/vol/${ctx.rig.orgId}/${v.id}/commits/`;
      // commit.json is written after the DB transaction; the reconciler retries it.
      const keys = await ctx.until('commit.json for every commit', async () => {
        const ks = (await listKeys(ctx.rig, prefix)).filter((k) => k.key.endsWith('/commit.json'));
        return ks.length >= 5 ? ks : null;
      }, 60_000, 2000);
      const client = s3(ctx.rig);
      const records = await Promise.all(keys.map(async (k) => JSON.parse(await client.file(k.key).text())));
      for (const r of records) {
        ctx.eq([r.v, r.volumeId, r.orgId], [1, v.id, ctx.rig.orgId], `commit.json ${r.commitId} identity`);
        ctx.check(typeof r.image?.sha === 'string' && typeof r.index?.sha === 'string', `commit.json ${r.commitId} names image and index`);
      }
      const head = records.filter((r) => r.onHead).sort((a, b) => b.seq - a.seq)[0];
      ctx.eq(head?.commitId, vol.head_commit_id, 'S3 head rule matches the API head');
      const apiIds = (await ctx.api.history(v.id, { limit: 50 })).commits.map((c) => c.id).sort();
      ctx.eq(records.filter((r) => r.onHead).map((r) => r.commitId).sort(), apiIds, 'S3 holds a commit.json for every head-chain commit');
      if (process.env.GV_REBUILD_CMD) {
        // Phase 2: GV_REBUILD_CMD="bun apps/api/scripts/vol-rebuild.ts --db pt_gv_scratch --volume {id}" (not yet written).
        const cmd = process.env.GV_REBUILD_CMD.replace('{id}', v.id);
        const p = Bun.spawnSync(['/bin/sh', '-c', cmd]);
        ctx.eq(p.exitCode, 0, `rebuild command: ${new TextDecoder().decode(p.stderr).slice(0, 300)}`);
      }
    },
  },
];
