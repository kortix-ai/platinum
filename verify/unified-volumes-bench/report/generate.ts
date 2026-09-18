#!/usr/bin/env bun
/**
 * Generates results/REPORT.md and results/summary.json from the per-run JSON files a
 * run produced. It never invents a number: anything absent prints as NOT MEASURED.
 *
 * Usage: bun report/generate.ts --runid <id> [--results-dir <dir>]
 */

import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  NOT_MEASURED,
  RUNGS,
  RUNG_NAMES,
  buildHeadToHead,
  deriveDelta,
  formatDerived,
  formatStat,
  pickMeasurement,
  type Rung,
  type RunResult,
} from './rungs.ts';

export interface FioResult {
  schema: 'uvbench/fio/v1';
  host: string;
  profile: string;
  fsync: boolean;
  iops: number | null;
  bw_mib_s: number | null;
  lat_p50_us: number | null;
  lat_p99_us: number | null;
}

export function loadRuns(dir: string): RunResult[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith('run-') && f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as RunResult);
}

export interface CollectSummary {
  schema: 'uvbench/collect-summary/v1';
  host: string;
  samples: number;
  peak_load1: number | null;
  min_root_free_pct: number | null;
  min_bench_free_pct: number | null;
  peak_dirty_mib: number | null;
  peak_staging_bytes: number | null;
  abort_events: number;
}

/** Reduce the read-only host samples. A field never observed stays null, and null prints NOT MEASURED. */
export function summarizeCollect(dir: string): CollectSummary[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.startsWith('collect-') && f.endsWith('.ndjson'));
  return files.map((f) => {
    const host = f.slice('collect-'.length, -'.ndjson'.length);
    const lines = readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean);
    let samples = 0, aborts = 0;
    let peakLoad: number | null = null, minRoot: number | null = null, minBench: number | null = null;
    let peakDirty: number | null = null, peakStaging: number | null = null;
    const max = (a: number | null, b: unknown) => (typeof b === 'number' ? (a === null ? b : Math.max(a, b)) : a);
    const min = (a: number | null, b: unknown) => (typeof b === 'number' ? (a === null ? b : Math.min(a, b)) : a);
    for (const line of lines) {
      let rec: any;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.state !== 'measured') continue;
      samples++;
      if (Array.isArray(rec.abort) && rec.abort.length > 0) aborts++;
      peakLoad = max(peakLoad, rec.load1);
      peakDirty = max(peakDirty, typeof rec.dirty_kb === 'number' ? rec.dirty_kb / 1024 : undefined);
      peakStaging = max(peakStaging, rec.staging_bytes);
      const fs = rec.filesystems || {};
      minRoot = min(minRoot, fs['/'] && fs['/'].free_pct);
      for (const mount of Object.keys(fs)) {
        if (mount === '/') continue;
        minBench = min(minBench, fs[mount].free_pct);
      }
    }
    return {
      schema: 'uvbench/collect-summary/v1' as const,
      host, samples,
      peak_load1: peakLoad, min_root_free_pct: minRoot, min_bench_free_pct: minBench,
      peak_dirty_mib: peakDirty === null ? null : Math.round(peakDirty),
      peak_staging_bytes: peakStaging, abort_events: aborts,
    };
  });
}

export function loadFio(dir: string): FioResult[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith('fio-') && f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as FioResult);
}

function num(v: number | null | undefined): string {
  return v === null || v === undefined ? NOT_MEASURED : String(v);
}

export function renderReport(
  runs: RunResult[],
  fio: FioResult[],
  runid: string,
  collect: CollectSummary[] = [],
): string {
  const out: string[] = [];
  const now = new Date().toISOString();

  out.push(`# Unified Volumes benchmark — run \`${runid}\``);
  out.push('');
  out.push(`Generated ${now}.`);
  out.push('');
  out.push(
    'Every latency in this report carries the durability rung it reached and the configuration ' +
      'it was measured in. A value printed as `NOT MEASURED` was not measured: it is not an ' +
      'estimate, not an interpolation, and not carried over from another configuration.',
  );
  out.push('');

  // --- Configurations -------------------------------------------------------
  out.push('## Configurations in this run');
  out.push('');
  out.push('| Config | `close_implies` | Rung reached at close() | Failure domain |');
  out.push('|---|---|---|---|');
  const seen = new Set<string>();
  for (const r of runs) {
    if (seen.has(r.config.id)) continue;
    seen.add(r.config.id);
    const fd = r.config.failure_domain_verified
      ? r.config.failure_domain
      : `${r.config.failure_domain} — **failure-domain: UNVERIFIED**`;
    out.push(
      `| \`${r.config.id}\` | \`${r.config.close_implies}\` | ${RUNG_NAMES[r.config.close_implies]} | ${fd} |`,
    );
  }
  out.push('');
  const closeSet = new Set(runs.map((r) => r.config.close_implies));
  if (closeSet.size > 1) {
    out.push(
      `> These configurations do not acknowledge at the same rung (${[...closeSet].join(', ')}). ` +
        'Head-to-head close() latency tables across them are refused below, by design.',
    );
    out.push('');
  }

  // --- Per-run detail -------------------------------------------------------
  out.push('## Per-configuration results');
  out.push('');
  for (const r of runs) {
    out.push(`### \`${r.config.id}\` — ${r.workload} @ concurrency ${r.concurrency} — **${r.status}**`);
    out.push('');
    if (r.status === 'SKIPPED') {
      out.push(`Skipped: ${r.skip_reason ?? 'no reason recorded'}`);
      out.push('');
      continue;
    }
    out.push('| Rung | Name | op | state | p50 ms | p95 ms | p99 ms | ops | throughput ops/s | warm-up discarded |');
    out.push('|---|---|---|---|---|---|---|---|---|---|');
    const ops = [...new Set(r.measurements.map((m) => m.op))];
    for (const rung of RUNGS) {
      for (const op of ops) {
        const m = pickMeasurement(r, rung as Rung, op);
        const state =
          m.state === 'measured'
            ? 'measured'
            : m.state === 'unavailable'
              ? `unavailable — ${m.reason}`
              : `not measured — ${m.reason}`;
        out.push(
          `| ${rung} | ${RUNG_NAMES[rung as Rung]} | ${op} | ${state} | ${formatStat(m, 'p50_ms')} | ` +
            `${formatStat(m, 'p95_ms')} | ${formatStat(m, 'p99_ms')} | ${formatStat(m, 'count')} | ` +
            `${formatStat(m, 'throughput_ops_s')} | ${formatStat(m, 'discarded_warmup')} |`,
        );
      }
    }
    out.push('');
    out.push(
      `Errors: ${r.errors.total} (rate ${(r.errors.rate * 100).toFixed(3)}%), timeouts ${r.errors.timeouts}.`,
    );
    out.push('');

    // D1 -> D3 gap: the number that makes an async acknowledgement honest.
    for (const op of ops) {
      const d = deriveDelta(
        pickMeasurement(r, 'D1', op),
        pickMeasurement(r, 'D3', op),
        'p99_ms',
      );
      out.push(`- \`${op}\` p99 gap between D1 (node-durable) and D3 (s3-durable): ${formatDerived(d)}`);
    }
    out.push('');

    if (r.correctness) {
      const c = r.correctness;
      out.push('**Correctness during load** (documented contract window ' + c.contract_window_ms + ' ms):');
      out.push('');
      out.push('| lost writes | stale reads beyond contract | torn/partial | duplicate ops | silently resolved conflicts |');
      out.push('|---|---|---|---|---|');
      out.push(
        `| ${c.lost_writes} | ${c.stale_reads_beyond_contract} | ${c.torn_or_partial} | ` +
          `${c.duplicate_ops} | ${c.silently_resolved_conflicts} |`,
      );
      out.push('');
    } else {
      out.push(`**Correctness during load**: ${NOT_MEASURED}`);
      out.push('');
    }

    if (r.recovery) {
      out.push(
        `**Recovery** (${r.recovery.scenario}): time to serve ${num(r.recovery.time_to_serve_ms)} ms; ` +
          `acknowledged writes lost ${num(r.recovery.acknowledged_writes_lost)} ` +
          `(acknowledged at rung ${r.recovery.acknowledged_at_rung}).`,
      );
    } else {
      out.push(`**Recovery / failover**: ${NOT_MEASURED}`);
    }
    out.push('');
  }

  // --- Head to head ---------------------------------------------------------
  out.push('## Head-to-head');
  out.push('');
  const workloads = [...new Set(runs.map((r) => r.workload))];
  for (const wl of workloads) {
    const group = runs.filter((r) => r.workload === wl && r.status !== 'SKIPPED');
    const ops = [...new Set(group.flatMap((r) => r.measurements.map((m) => m.op)))];
    if (group.length < 2) {
      out.push(
        `### ${wl}: no comparison possible — only ${group.length} configuration produced results. ` +
          'Single-configuration numbers are in the per-configuration section above.',
      );
      out.push('');
      continue;
    }
    for (const rung of RUNGS) {
      // A rung no configuration measured gets one line, not a refusal per operation.
      const anyMeasured = group.some((r) =>
        ops.some((op) => pickMeasurement(r, rung as Rung, op).state === 'measured'),
      );
      if (!anyMeasured) {
        out.push(`### ${wl} — ${rung} (${RUNG_NAMES[rung as Rung]}): no configuration measured this rung.`);
        out.push('');
        continue;
      }
      for (const op of ops) {
        const res = buildHeadToHead(group, rung as Rung, op);
        if (!res.ok) {
          out.push(`### ${wl} — ${rung} — \`${op}\`: REFUSED`);
          out.push('');
          out.push(`> ${res.error.message}`);
          out.push('>');
          for (const d of res.error.details) out.push(`> - ${d}`);
          out.push('');
          continue;
        }
        out.push(
          `### ${wl} — ${rung} (${RUNG_NAMES[rung as Rung]}) — \`${op}\` — all configs acknowledge at \`${res.table.close_implies}\``,
        );
        out.push('');
        out.push('| Config | Failure domain | p50 ms | p95 ms | p99 ms |');
        out.push('|---|---|---|---|---|');
        for (const row of res.table.rows) {
          out.push(`| \`${row.config}\` | ${row.failure_domain} | ${row.p50} | ${row.p95} | ${row.p99} |`);
        }
        out.push('');
      }
    }
  }

  // --- fio ------------------------------------------------------------------
  out.push('## Raw device characterization (fio) — NOT comparable to the results above');
  out.push('');
  out.push(
    '> These are raw block-device and filesystem numbers from a single host. They are **not ' +
      'comparable to any end-to-end result in this report**: they cross none of the network, ' +
      'metadata, or object-store paths a volume write crosses. Use them only to explain an ' +
      'end-to-end number, never to stand in for one.',
  );
  out.push('');
  if (fio.length === 0) {
    out.push(`No fio profiles were run: ${NOT_MEASURED}`);
  } else {
    out.push('| Host | Profile | fsync=1 | IOPS | BW MiB/s | lat p50 us | lat p99 us |');
    out.push('|---|---|---|---|---|---|---|');
    for (const f of fio) {
      out.push(
        `| ${f.host} | ${f.profile} | ${f.fsync ? 'yes' : 'no'} | ${num(f.iops)} | ${num(f.bw_mib_s)} | ` +
          `${num(f.lat_p50_us)} | ${num(f.lat_p99_us)} |`,
      );
    }
  }
  out.push('');

  // --- Resource sampling ----------------------------------------------------
  out.push('## Resource sampling during the run');
  out.push('');
  if (collect.length === 0) {
    out.push(`No host samples were collected: ${NOT_MEASURED}`);
  } else {
    out.push('| Host | samples | peak load1 | min root free % | min bench fs free % | peak dirty MiB | peak sync backlog bytes | abort events |');
    out.push('|---|---|---|---|---|---|---|---|');
    for (const c of collect) {
      out.push(
        `| ${c.host} | ${c.samples} | ${num(c.peak_load1)} | ${num(c.min_root_free_pct)} | ` +
          `${num(c.min_bench_free_pct)} | ${num(c.peak_dirty_mib)} | ${num(c.peak_staging_bytes)} | ${c.abort_events} |`,
      );
    }
  }
  out.push('');
  out.push(`S3 request counts and cost drivers: ${NOT_MEASURED} — not observable from the hosts; ` +
    'they come from the bucket\'s own request metrics and are only reported when that export is attached.');
  out.push('');

  // --- Case ledger ----------------------------------------------------------
  out.push('## Case ledger');
  out.push('');
  const passed = runs.filter((r) => r.status === 'PASSED');
  const failed = runs.filter((r) => r.status === 'FAILED');
  const skipped = runs.filter((r) => r.status === 'SKIPPED');
  out.push(`- PASSED: ${passed.length}`);
  for (const r of passed) out.push(`  - ${r.config.id} / ${r.workload} / c=${r.concurrency}`);
  out.push(`- FAILED: ${failed.length}`);
  for (const r of failed) out.push(`  - ${r.config.id} / ${r.workload} / c=${r.concurrency}`);
  out.push(`- SKIPPED: ${skipped.length}`);
  for (const r of skipped)
    out.push(`  - ${r.config.id} / ${r.workload} / c=${r.concurrency} — ${r.skip_reason ?? 'no reason recorded'}`);
  out.push('');
  if (skipped.length > 0) {
    out.push(
      '> A skipped case is not a passing case. Nothing in this report describes a configuration ' +
        'as verified on the strength of cases that did not run.',
    );
    out.push('');
  }

  return out.join('\n');
}

export function renderSummary(
  runs: RunResult[],
  fio: FioResult[],
  runid: string,
  collect: CollectSummary[] = [],
) {
  return {
    schema: 'uvbench/summary/v1',
    runid,
    generated_at: new Date().toISOString(),
    configurations: [...new Map(runs.map((r) => [r.config.id, r.config])).values()],
    cases: runs.map((r) => ({
      config: r.config.id,
      close_implies: r.config.close_implies,
      workload: r.workload,
      concurrency: r.concurrency,
      status: r.status,
      skip_reason: r.skip_reason ?? null,
      errors: r.errors,
      correctness: r.correctness ?? null,
      recovery: r.recovery ?? null,
      measurements: r.measurements,
    })),
    fio,
    collect,
    ledger: {
      passed: runs.filter((r) => r.status === 'PASSED').length,
      failed: runs.filter((r) => r.status === 'FAILED').length,
      skipped: runs.filter((r) => r.status === 'SKIPPED').length,
    },
  };
}

function main(argv: string[]) {
  let runid = '';
  let dir = join(import.meta.dir, '..', 'results');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--runid') runid = argv[++i] ?? '';
    else if (argv[i] === '--results-dir') dir = argv[++i] ?? dir;
  }
  if (!runid) {
    console.error('report/generate.ts: --runid is required');
    process.exit(2);
  }
  const runDir = join(dir, runid);
  const runs = loadRuns(runDir);
  const fio = loadFio(runDir);
  const collect = summarizeCollect(runDir);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'REPORT.md'), renderReport(runs, fio, runid, collect));
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(renderSummary(runs, fio, runid, collect), null, 2));
  console.log(
    `wrote ${join(runDir, 'REPORT.md')} and summary.json ` +
      `(${runs.length} run files, ${fio.length} fio files, ${collect.length} sampled hosts)`,
  );
}

if (import.meta.main) main(process.argv.slice(2));
