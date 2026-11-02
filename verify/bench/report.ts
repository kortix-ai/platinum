// Renders the bench history as one self-contained HTML trend report.
//
//   PT_TOKEN=... bun verify/bench/report.ts [--source volume|local] [--out <file>] [--upload] [--last <n>]
//
// --source volume (the default when a token is set) reads index/<suite>.jsonl
// from the BENCH_VOLUME volume (default platinum-bench); --source local reads
// verify/bench/results/<suite>/history.jsonl. The report shows, per suite, the
// last run's pass/fail and gates, a pass/fail strip of every run, one time
// series per numeric gate (with its limit as a dashed line) and per charted
// metric, and embeds the latest swarm-city render. --upload also writes it to
// the volume at report/index.html.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Api, ENVS, LocalStore, RESULTS_DIR, VolumeStore, benchToken, ensureDir, type BenchRecord, type Gate, type Store } from './lib.ts';
import { SUITES, suite as suiteDef } from './suites.ts';

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const hasToken = !!(process.env.PT_BENCH_TOKEN || process.env.PT_TOKEN);
const source = opt('--source') ?? (hasToken ? 'volume' : 'local');
const outPath = opt('--out') ?? join(RESULTS_DIR, 'report.html');
const LAST = Number(opt('--last') ?? 60);
const volName = process.env.BENCH_VOLUME ?? 'platinum-bench';
const remote = source === 'volume' ? new VolumeStore(new Api(ENVS.dev, benchToken()), volName) : null;
const store: Store = remote ?? new LocalStore();

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const fmt = (x: number | null | undefined) => x === null || x === undefined ? '—' : Math.abs(x) >= 1000 ? Math.round(x).toLocaleString('en-US') : +x.toFixed(2) + '';
const short = (iso: string) => iso.slice(5, 16).replace('T', ' ');

/** One series over runs, as a small line chart; `limit` draws the gate as a dashed line. */
function chart(title: string, recs: BenchRecord[], val: (r: BenchRecord) => number | null | undefined, limit: number | null, op?: string) {
  const pts = recs.map((r, i) => ({ i, r, y: val(r) })).filter((p): p is { i: number; r: BenchRecord; y: number } => typeof p.y === 'number');
  if (!pts.length) return '';
  const W = 320, H = 132, L = 46, R = 10, T = 12, B = 22;
  const ys = pts.map((p) => p.y).concat(limit !== null ? [limit] : []);
  let lo = Math.min(0, ...ys), hi = Math.max(...ys); if (hi === lo) hi = lo + 1; hi += (hi - lo) * 0.08;
  const n = Math.max(1, recs.length - 1);
  const x = (i: number) => L + (recs.length === 1 ? (W - L - R) / 2 : (i / n) * (W - L - R));
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const path = pts.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.y).toFixed(1)}`).join('');
  const grid = [lo, (lo + hi) / 2, hi].map((g) => `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" class="grid"/><text x="${L - 6}" y="${y(g) + 3}" class="ax" text-anchor="end">${fmt(g)}</text>`).join('');
  const lim = limit !== null ? `<line x1="${L}" x2="${W - R}" y1="${y(limit)}" y2="${y(limit)}" class="limit"/><text x="${W - R}" y="${y(limit) - 4}" class="ax" text-anchor="end">gate ${esc(op ?? '')} ${fmt(limit)}</text>` : '';
  const dots = pts.map((p) => {
    const g = p.r.gates?.[title];
    const bad = g ? !g.pass : false;
    return `<g class="pt"><circle cx="${x(p.i)}" cy="${y(p.y)}" r="9" class="hit"/><circle cx="${x(p.i)}" cy="${y(p.y)}" r="${bad ? 4.5 : 3}" class="${bad ? 'dot bad' : 'dot'}"/><title>${esc(p.r.run)} · ${esc(short(p.r.at))}\n${esc(title)} = ${fmt(p.y)}${g ? ` (${g.pass ? 'pass' : 'FAIL'})` : ''}\n${esc(p.r.git_sha.slice(0, 9))}</title></g>`;
  }).join('');
  const last = pts[pts.length - 1];
  return `<figure class="chart"><figcaption><span>${esc(title)}</span><b>${fmt(last.y)}</b></figcaption>
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)} over ${pts.length} runs">${grid}${lim}<path d="${path}" class="line"/>${dots}
<text x="${L}" y="${H - 6}" class="ax">${esc(short(recs[0].at))}</text><text x="${W - R}" y="${H - 6}" class="ax" text-anchor="end">${esc(short(recs[recs.length - 1].at))}</text></svg></figure>`;
}

const badge = (ok: boolean) => `<span class="badge ${ok ? 'pass' : 'fail'}">${ok ? '✓ PASS' : '✕ FAIL'}</span>`;
const gateRow = (k: string, g: Gate) => `<tr class="${g.pass ? '' : 'bad'}"><td>${g.pass ? (g.advisory ? '○' : '✓') : '✕'}</td><td>${esc(k)}</td><td class="num">${fmt(g.value)}</td><td class="num">${g.limit === null ? (g.advisory ? 'advisory' : '—') : `${esc(g.op)} ${fmt(g.limit)}`}</td><td class="note">${esc(g.note ?? '')}</td></tr>`;

const names = [...new Set([...SUITES.map((s) => s.name), ...(await store.suites())])];
const sections: string[] = [];
const overview: string[] = [];
let city: { html: string; rec: BenchRecord } | null = null;
for (const name of names) {
  const recs = (await store.history(name).catch(() => [])).slice(-LAST);
  if (!recs.length) continue;
  const last = recs[recs.length - 1];
  const def = suiteDef(name);
  overview.push(`<tr><td>${badge(last.ok)}</td><td><a href="#${esc(name)}">${esc(name)}</a></td><td>${esc(last.run)}</td><td>${esc(short(last.at))}</td><td class="num">${recs.filter((r) => r.ok).length}/${recs.length}</td></tr>`);
  const strip = recs.map((r) => `<span class="sq ${r.ok ? 'ok' : 'no'}" title="${esc(r.run)} · ${esc(short(r.at))} · ${r.ok ? 'pass' : 'fail'}"></span>`).join('');
  const numericGates = Object.entries(last.gates).filter(([, g]) => g.limit !== null && !(g.op === '==' && (g.limit === 0 || g.limit === 1)) || (g.advisory && g.value !== null));
  const charts = [
    ...numericGates.map(([k, g]) => chart(k, recs, (r) => r.gates?.[k]?.value, g.limit, g.op)),
    ...(def?.charts ?? []).map((m) => chart(m, recs, (r) => r.metrics?.[m], null)),
  ].join('');
  sections.push(`<section id="${esc(name)}"><div class="head"><h2>${esc(name)}</h2>${badge(last.ok)}</div>
<p class="what">${esc(def?.what ?? '')}</p>
<p class="meta">Last run <b>${esc(last.run)}</b> at ${esc(last.at)} · ${esc(last.git_sha.slice(0, 9))} · ${last.duration_s ?? '—'} s · ${esc(Object.entries(last.params).map(([k, v]) => `${k}=${v}`).join(' '))}</p>
<div class="strip" aria-label="every run, oldest first">${strip}</div>
<div class="charts">${charts || '<p class="meta">No numeric series yet.</p>'}</div>
<details><summary>Gates of the last run (${Object.values(last.gates).filter((g) => g.pass).length}/${Object.keys(last.gates).length} pass)</summary>
<table><thead><tr><th></th><th>gate</th><th>value</th><th>limit</th><th>note</th></tr></thead><tbody>${Object.entries(last.gates).map(([k, g]) => gateRow(k, g)).join('')}</tbody></table></details></section>`);
  if (name === 'swarm-city') {
    for (const r of [...recs].reverse()) {
      const a = r.artifacts.find((p) => p.endsWith('city.html'));
      const bytes = a ? await store.artifact(a).catch(() => null) : null;
      if (bytes) { city = { html: new TextDecoder().decode(bytes), rec: r }; break; }
    }
  }
}

const cityBlock = city ? `<section id="city"><div class="head"><h2>Latest swarm city</h2>${badge(city.rec.ok)}</div>
<p class="meta">${esc(city.rec.run)} · N=${esc(city.rec.params.N)} · ${esc(city.rec.at)}</p>
<iframe title="swarm city render" srcdoc="${esc(city.html)}" loading="lazy"></iframe></section>` : '';

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Platinum bench trends</title>
<style>
:root{--bg:#fcfcfb;--card:#f3f2ef;--fg:#0b0b0b;--fg2:#52514e;--grid:#e2e1dc;--line:#2a78d6;--good:#0ca30c;--bad:#d03b3b;--limit:#52514e}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#1a1a19;--card:#232321;--fg:#f0efec;--fg2:#c3c2b7;--grid:#383835;--line:#3987e5;--limit:#c3c2b7}}
:root[data-theme="dark"]{--bg:#1a1a19;--card:#232321;--fg:#f0efec;--fg2:#c3c2b7;--grid:#383835;--line:#3987e5;--limit:#c3c2b7}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px}h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:0}
a{color:var(--line)}section{background:var(--card);border-radius:10px;padding:16px;margin:16px 0}
.head{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.what,.meta{color:var(--fg2);margin:6px 0}.meta{font-size:12px;overflow-wrap:anywhere}
.badge{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid}.pass{color:var(--good)}.fail{color:var(--bad)}
.strip{display:flex;flex-wrap:wrap;gap:2px;margin:8px 0}.sq{width:10px;height:10px;border-radius:2px}.sq.ok{background:var(--good)}.sq.no{background:var(--bad)}
.charts{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.chart{margin:0;background:var(--bg);border-radius:8px;padding:8px}.chart figcaption{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--fg2)}.chart b{color:var(--fg)}
svg{width:100%;height:auto;display:block}.grid{stroke:var(--grid);stroke-width:1}.ax{fill:var(--fg2);font-size:9px}
.line{fill:none;stroke:var(--line);stroke-width:2;stroke-linejoin:round}.dot{fill:var(--line);stroke:var(--bg);stroke-width:2}.dot.bad{fill:var(--bad)}
.hit{fill:transparent}.pt:hover .dot{r:5}.limit{stroke:var(--limit);stroke-width:1;stroke-dasharray:4 3}
table{border-collapse:collapse;width:100%;font-size:12px;margin-top:8px}td,th{text-align:left;padding:4px 6px;border-bottom:1px solid var(--grid);vertical-align:top}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}tr.bad td{color:var(--bad)}.note{color:var(--fg2);overflow-wrap:anywhere}
.wrap{overflow-x:auto}details summary{cursor:pointer;margin-top:10px;color:var(--fg2)}iframe{width:100%;height:900px;border:0;border-radius:8px;background:#0f1512}
</style></head><body><main>
<h1>Platinum bench: volumes and node share</h1>
<p class="meta">Development · ${esc(store.where)} · rendered ${esc(new Date().toISOString())} · last ${LAST} runs per suite. Gates: verify/bench/gates.ts.</p>
<section><h2>Last run per suite</h2><div class="wrap"><table><thead><tr><th></th><th>suite</th><th>run</th><th>at (UTC)</th><th class="num">passing runs</th></tr></thead><tbody>${overview.join('') || '<tr><td colspan="5">No runs yet.</td></tr>'}</tbody></table></div></section>
${cityBlock}
${sections.join('\n')}
</main></body></html>`;

ensureDir(outPath);
writeFileSync(outPath, html);
console.log(`report: ${outPath} (${(html.length / 1024).toFixed(0)} KiB, ${overview.length} suites, from ${store.where})`);
if (argv.includes('--upload') && remote) { await remote.putOk('report/index.html', html); console.log(`uploaded to ${remote.where} at report/index.html`); }
