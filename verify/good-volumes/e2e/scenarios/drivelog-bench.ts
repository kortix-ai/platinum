// Drive sync latency on ordinary closed files only: W writers each drop a
// new small file every second (alternately fsynced and not) into one shared
// drive volume, R more sandboxes only read, and every sandbox logs when each
// other writer's file first shows up (torture/lat.py). With no other workload
// the number is the propagation path itself. GV_LB_CHURN adds that many more
// sandboxes churning their own folders (torture/churn.py) on the same volume,
// so the probes are measured on a busy drive.
//
//   GV_LB_WRITERS (1)  GV_LB_READERS (3)  GV_LB_SECS (90)  GV_LB_CHURN (0)
//   GV_LAT_OUT=<file>  append every (file, receiver, ms) sample as JSON lines
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Scenario } from '../lib/harness';

const W = Number(process.env.GV_LB_WRITERS ?? 1);
const R = Number(process.env.GV_LB_READERS ?? 3);
const SECS = Number(process.env.GV_LB_SECS ?? 90);
const C = Number(process.env.GV_LB_CHURN ?? 0);

function quant(a: number[], p: number) {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor((s.length * p) / 100))] : NaN;
}

const bench: Scenario = {
  id: 'lb01-drive-latency',
  title: 'drive sync latency of plain closed-file writes: writers and readers on one volume',
  tags: ['multi-host', 'guest', 'slow'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('lb', 'drive');
    await ctx.api.write(v.id, '/lat/.keep.tmp', 'x');
    const n = W + R;
    const all = await Promise.all(Array.from({ length: n + C }, (_, i) => ctx.sandbox({ host: i, cpu: 2, ramMb: 1024, keep: !!process.env.GV_TT_KEEP, volumes: { '/d': { volume: v.name } } })));
    const ss = all.slice(0, n);
    const churners = all.slice(n);
    const b64 = (f: string) => Buffer.from(readFileSync(join(import.meta.dir, '..', 'torture', f))).toString('base64');
    const lat = b64('lat.py');
    const churn = b64('churn.py');
    await Promise.all(ss.map((s) => s.sh(`mkdir -p /opt/tt && rm -f /tmp/tt* && echo ${lat} | base64 -d > /opt/tt/lat.py`)));
    await Promise.all(churners.map((s) => s.sh(`mkdir -p /opt/tt && rm -f /tmp/tt* && echo ${churn} | base64 -d > /opt/tt/churn.py`)));
    await ctx.until('every mount sees /lat', async () => (await Promise.all(ss.map((s) => s.sh('test -d /d/lat', { allowFail: true })))).every((r) => r.exit_code === 0), 120_000, 1000);
    ctx.log(`   volume ${v.id}; ${W} writer(s), ${R} reader(s), ${C} churner(s); ${SECS} s`);
    // The churn starts first and runs past the probes, so every probe file lands on a busy drive.
    await Promise.all(churners.map((s, i) => ctx.api.startProcess(s.id, `python3 /opt/tt/churn.py /d c${i} ${SECS + 60} ${i + 1} >>/tmp/tt-churn.log 2>&1`)));
    if (C) await new Promise((r) => setTimeout(r, 15_000));
    await Promise.all(ss.map((s, i) => ctx.api.startProcess(s.id, `python3 /opt/tt/lat.py /d s${i} ${SECS} ${i < W ? 1 : 0} >>/tmp/tt-bg.log 2>&1`)));
    try {
      await ctx.until('every probe finished', async () => (await Promise.all(ss.map((s) => s.sh('test -e /tmp/tt-lat.done', { allowFail: true })))).every((r) => r.exit_code === 0), SECS * 1000 + 120_000, 2000);
    } catch (e) {
      for (const s of ss) ctx.log(`   ${s.id}: ${(await s.out('tail -c 400 /tmp/tt-bg.log 2>/dev/null; ls /tmp | head; true').catch((x) => String(x))).replace(/\n/g, ' | ')}`);
      throw e;
    }
    const out: Record<string, number[]> = { fsync: [], plain: [] };
    let expected = 0;
    for (let i = 0; i < W; i++) expected += Number(await ss[i].out('cat /tmp/tt-lat.done')) * (n - 1);
    for (const s of ss) {
      for (const l of (await s.out('cat /tmp/tt-lat.jsonl 2>/dev/null')).split('\n').filter(Boolean)) {
        const r = JSON.parse(l);
        out[r.name.endsWith('-f') ? 'fsync' : 'plain'].push(r.ms);
        if (process.env.GV_LAT_OUT) appendFileSync(process.env.GV_LAT_OUT, JSON.stringify({ vol: v.id, name: r.name, recv: s.id, ms: r.ms, w: r.w }) + '\n');
      }
    }
    const seen = out.fsync.length + out.plain.length;
    for (const [k, a] of Object.entries(out)) {
      for (const x of a) ctx.metric(`lb_latency_${k}_ms`, x);
      ctx.log(`   ${k} write -> seen by another sandbox: n=${a.length} p50 ${quant(a, 50)} ms p95 ${quant(a, 95)} ms max ${quant(a, 100)} ms`);
    }
    ctx.log(`   seen ${seen} of ${expected} (the last second's files may still be in flight when a probe stops)`);
  },
};

export const driveLogBenchScenarios: Scenario[] = [bench];
