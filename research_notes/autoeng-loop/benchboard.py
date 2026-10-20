#!/usr/bin/env python3
"""benchboard — live optimization + system observability panel.

Panels: the multi-armed bandit (which search backend is winning), the
empirical-Bernstein cut-early race, convergence, the Pareto front, the REAL run
ledger (every workload run against the bench with its gate verdicts), the
spawn-latency distribution of the latest run (client-observed vs server-side),
the stress knee, and the system-under-test vitals (the bench CP's aec_* gauges +
health latency). Reads benchloop's benchstate.json (the optimization), the
harness ledger benchruns.jsonl (the measurements), kneestate.json (the stress
ramp), and polls the CP. Basic-auth gated; tokens stay server-side.

  CP_URL=http://<cp>:3000 BENCH_ADMIN_TOKEN=.. BENCH_USER=admin BENCH_PASS=.. \
  BENCH_STATE=/root/benchstate.json BENCH_LEDGER=/root/benchruns.jsonl python3 benchboard.py
"""
from __future__ import annotations

import base64
import hmac
import json
import os
import threading
import time
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import panel_labels  # plain names for every internal code (labels.json + check_docs.json)
import loadlab_panel  # the Load Lab page + its server-side proxy to the bench-CP engine (verify/giga/LOADLAB.md)
import panel_evidence
import panel_charts

CP = os.environ.get("CP_URL", "http://127.0.0.1:3000").rstrip("/")
TOKEN = os.environ.get("BENCH_ADMIN_TOKEN", "")
PORT = int(os.environ.get("PORT", "8080"))
PANEL_USER = os.environ.get("BENCH_USER", "admin")
PANEL_PASS = os.environ.get("BENCH_PASS", "")
STATE = os.environ.get("BENCH_STATE", "/root/benchstate.json")
LEDGER = os.environ.get("BENCH_LEDGER", "/root/benchruns.jsonl")
KNEE = os.environ.get("BENCH_KNEE", "/root/kneestate.json")
# What the bench hardware is, shown on the panel so nobody reads an absolute
# bench latency as a prod number.
FIDELITY = os.environ.get("BENCH_FIDELITY_NOTE", "")
# Code experiments (paired A/B of candidate patches), written by ab_analyze runs.
EXPERIMENTS = os.environ.get("BENCH_EXPERIMENTS", "/root/experiments.json")
# Twin fidelity: prod-measured vs twin-predicted phase latencies (written by twin.py fit).
TWIN = os.environ.get("BENCH_TWIN", "/root/twin.json")
# Code proposals (propose.py → proposals.jsonl): candidate patches and their gates.
PROPOSALS = os.environ.get("BENCH_PROPOSALS", "/root/proposals.jsonl")
# Prod health, read-only (pae observe -> prod_tail.py --summary, copied in here).
PRODWATCH = os.environ.get("BENCH_PRODWATCH", "/root/prodwatch.json")
WINS = os.environ.get("BENCH_WINS", "/root/wins.json")  # ship.py: every win walked to prod
# What the test and load system found, in plain words (hand-kept; read on every request, so editing
# the file updates the Findings tab without a restart).
FINDINGS = os.environ.get("BENCH_FINDINGS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "findings.json"))
# The 24/7 twin suite (suite.py on the bench CP, served next to the CP API).
SUITE_URL = os.environ.get("BENCH_SUITE_URL", CP.rsplit(":", 1)[0] + ":8080/suite-latest.json")
_suite: dict = {}
# The eval leaderboard (rate.py on the bench CP): every candidate rated by the same exam.
LB_URL = os.environ.get("BENCH_LB_URL", SUITE_URL.rsplit("/", 1)[0] + "/leaderboard.json")
_lb: dict = {}
# The giga eval (verify/giga on the bench CP): correctness + every start kind, twin and prod synthetic.
GIGA_URL = os.environ.get("BENCH_GIGA_URL", SUITE_URL.rsplit("/", 1)[0] + "/giga-summary.json")
_giga: dict = {}
# The per-deploy Dev regression diff (giga-sync on the bench CP): what the last Dev deploy broke or fixed.
DEVREG_URL = os.environ.get("BENCH_DEVREG_URL", SUITE_URL.rsplit("/", 1)[0] + "/giga-dev-regressions.json")
_devreg: dict = {}
# Timestamped evaluator self-check receipts, not live product or A/A certification.
META_EVAL_URL = os.environ.get("BENCH_META_EVAL_URL", SUITE_URL.rsplit("/", 1)[0] + "/meta-eval-latest.json")
_meta_eval: dict = {}


def _suite_poller():
    global _suite, _lb, _giga, _devreg, _meta_eval
    while True:
        for url, name in ((SUITE_URL, "_suite"), (LB_URL, "_lb"), (GIGA_URL, "_giga"), (DEVREG_URL, "_devreg"), (META_EVAL_URL, "_meta_eval")):
            try:
                with urllib.request.urlopen(url, timeout=8) as r:
                    globals()[name] = json.loads(r.read().decode())
            except Exception:
                pass  # keep the last good copy; the card shows its age
        time.sleep(60)


def _proposals(n=12):
    try:
        rows = [json.loads(l) for l in open(PROPOSALS) if l.strip()]
    except Exception:
        return []
    keep = ("id", "hypothesis", "title", "base", "verdict", "gates", "tests", "diff_stat", "codex_s", "model", "ts")
    return [{k: r.get(k) for k in keep} for r in rows[-n:]]
WINDOW = 180
_samples: deque = deque(maxlen=WINDOW)
_lock = threading.Lock()
_GAUGES = ("aec_host_mem_used_pct", "aec_hosts_healthy", "aec_hosts_total",
           "aec_sandboxes", "aec_cells_running", "aec_commands_oldest_in_progress_age_s")


def _probe():
    t = time.perf_counter()
    ok = False
    try:
        with urllib.request.urlopen(CP + "/health", timeout=5) as r:
            r.read()
            ok = 200 <= r.status < 400
    except Exception:
        pass
    lat = (time.perf_counter() - t) * 1000.0
    g = {}
    if TOKEN:
        try:
            req = urllib.request.Request(CP + "/metrics", headers={"authorization": f"Bearer {TOKEN}"})
            with urllib.request.urlopen(req, timeout=5) as r:
                for line in r.read().decode().splitlines():
                    if line and line[0] != "#" and " " in line:
                        k, _, v = line.rpartition(" ")
                        base = k.split("{")[0]
                        if base in _GAUGES:
                            try:
                                # mem_used_pct is per-host: keep the max, sum the rest
                                fv = float(v)
                                g[base] = max(g.get(base, 0.0), fv) if base == "aec_host_mem_used_pct" else g.get(base, 0.0) + fv
                            except ValueError:
                                pass
        except Exception:
            pass
    return {"t": time.time(), "lat": round(lat, 1), "ok": ok, "g": g}


def _poller():
    while True:
        s = _probe()
        with _lock:
            _samples.append(s)
        time.sleep(2.0)


def _read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return {}


def _ledger_tail(max_runs=40, max_bytes=4_000_000):
    """Last `max_runs` run entries. Reads only the file tail; a torn last line
    (writer mid-append) is skipped, never fatal."""
    try:
        with open(LEDGER, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - max_bytes))
            chunk = f.read().decode("utf-8", "replace")
    except Exception:
        return [], []
    runs = []
    for line in chunk.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("kind") == "run":
            runs.append(e)
    runs = runs[-max_runs:]
    last_recs = runs[-1].get("records", []) if runs else []
    return [r["summary"] for r in runs], last_recs


HTML = panel_evidence.inject(panel_charts.inject(panel_labels.inject(r"""<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Benchmaxxer</title>
<style>
:root{color-scheme:dark;--bg:#000;--card:#0a0a0a;--line:#1f1f1f;--ring:#27272a;--fg:#fafafa;--mut:#a1a1aa;--dim:#71717a;
 --ok:#22c55e;--bad:#ef4444;--warn:#f59e0b;--run:#3b82f6;--r:8px;
 --sans:Geist,Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
html,body{background:var(--bg)}
body{margin:0;color:var(--fg);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
a{color:var(--fg);text-decoration:none}a:hover{text-decoration:underline}
header{position:sticky;top:0;z-index:10;background:rgba(0,0,0,.9);border-bottom:1px solid var(--line)}
.bar{max-width:1200px;margin:0 auto;padding:0 24px;min-height:56px;display:flex;align-items:center;gap:12px}
.brand{font-weight:600;font-size:14px;letter-spacing:-.01em}
.env{font-size:12px;color:var(--mut);border:1px solid var(--line);border-radius:6px;padding:1px 8px}
.upd{margin-left:auto;color:var(--dim);font-size:12px}
nav{max-width:1200px;margin:0 auto;padding:0 16px;display:flex;gap:4px;align-items:stretch;flex-wrap:wrap}
nav a,nav>details>summary{color:var(--mut);font-size:14px;padding:10px 8px;border-bottom:2px solid transparent;white-space:nowrap}
nav a:hover{color:var(--fg);text-decoration:none}
nav a.on,nav>details>summary.on{color:var(--fg);border-bottom-color:var(--fg)}
main{max-width:1200px;margin:0 auto;padding:28px 24px 64px}
section.tab{display:none}section.tab.on{display:block}
h2{font-size:14px;font-weight:600;margin:0}
.h{display:flex;align-items:baseline;gap:12px;margin:32px 0 6px;flex-wrap:wrap}.tab>.h:first-child{margin-top:0}
.h .s{color:var(--dim);font-size:12px}
.lead{color:var(--mut);font-size:13px;margin:0 0 12px;max-width:860px;line-height:1.55}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);min-width:0}
.pad{padding:16px}
.kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
@media(max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:520px){.kpis{grid-template-columns:minmax(0,1fr)}}
.kpi{padding:16px;cursor:pointer;text-align:left;color:inherit;font:inherit;background:var(--card);border:1px solid var(--line);border-radius:var(--r);min-width:0;display:flex;flex-direction:column}
.kpi:hover{border-color:var(--ring)}.kpi.on{border-color:#52525b}
.kpi .l{font-size:12px;color:var(--mut);display:flex;align-items:center;gap:8px}
.kpi .kb{margin-left:auto;font-size:12px;white-space:nowrap}
.kpi .v{font-size:28px;font-weight:600;letter-spacing:-.02em;margin:8px 0 4px;line-height:1.1}
.kpi .c{font-size:12px;color:var(--mut);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kpi .x{font-size:12px;color:var(--dim);margin-top:8px;line-height:1.45}
.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#3f3f46;flex:none}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.warn{background:var(--warn)}.dot.run{background:var(--run)}
.t-ok{color:var(--ok)}.t-bad{color:var(--bad)}.t-warn{color:var(--warn)}.t-run{color:var(--run)}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:20px;padding:0 8px;border:1px solid var(--line);border-radius:6px;color:var(--mut);white-space:nowrap}
.badge.ok{color:var(--ok)}.badge.bad{color:var(--bad)}.badge.warn{color:var(--warn)}.badge.run{color:var(--run)}
.cid{font-family:var(--mono);font-size:11px;color:var(--dim);margin-left:6px;white-space:nowrap}
.term{border-bottom:1px dotted #52525b;cursor:help}
.detail{margin-top:12px}.detail>div{display:none}.detail>div.on{display:block}
table{width:100%;border-collapse:collapse}
th,td{padding:9px 12px;text-align:left;font-size:13px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--dim);font-weight:500;font-size:12px;white-space:nowrap}
th[title]{cursor:help}th[title] span{border-bottom:1px dotted #3f3f46}
tbody tr:last-child td{border-bottom:0}
td.n,th.n{text-align:right}
tbody tr.x{cursor:pointer}tbody tr.x:hover td{background:#0f0f0f}
tr.more{display:none}tr.more.on{display:table-row}tr.more td{background:#050505;color:var(--mut);font-size:12px;padding:12px 16px}
.mono,code{font-family:var(--mono);font-size:12px}code{color:var(--mut)}
.trunc{max-width:440px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.two{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
table.fixed{table-layout:fixed;min-width:1000px}table.fixed .trunc{max-width:none}table.fixed tr.more td{white-space:normal}
.muted{color:var(--mut)}.dim{color:var(--dim)}.sm{font-size:12px}
.stats{display:flex;gap:28px;flex-wrap:wrap;padding:16px}
.stat{max-width:190px}.stat .l{font-size:12px;color:var(--mut)}.stat .v{font-size:20px;font-weight:600}.stat .cap{font-size:12px;color:var(--dim);line-height:1.4;margin-top:2px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:12px}
.list{padding:4px 0}.list div{padding:8px 16px;display:flex;gap:10px;align-items:baseline;font-size:13px;border-bottom:1px solid var(--line)}.list div:last-child{border-bottom:0}
details{border:1px solid var(--line);border-radius:var(--r);background:var(--card);margin-top:12px}
details>summary{cursor:pointer;padding:12px 16px;font-size:13px;color:var(--mut);list-style:none}
details>summary .dim{margin-left:8px}
details>summary::-webkit-details-marker{display:none}
details>summary::after{content:"+";float:right;color:var(--dim)}details[open]>summary::after{content:"\2212"}
details[open]>summary{border-bottom:1px solid var(--line);color:var(--fg)}
.empty{padding:16px;color:var(--dim);font-size:13px}
.detail,.detail [id]{scroll-margin-top:112px}
.alh{display:flex;gap:10px;align-items:center;padding:12px 16px;font-size:13px;border-bottom:1px solid var(--line)}.alh:last-child{border-bottom:0}
.alh .go{margin-left:auto;color:var(--mut);font-size:12px;white-space:nowrap}.alh .go+.go{margin-left:12px}.alh .go:hover{color:var(--fg)}
.stages{display:inline-flex;gap:4px;align-items:center}
.stages i{width:6px;height:6px;border-radius:50%;background:#27272a}.stages i.y{background:var(--ok)}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.chip{font:12px var(--sans);color:var(--mut);background:transparent;border:1px solid var(--line);border-radius:6px;padding:3px 10px;cursor:pointer}
.chip:hover{border-color:var(--ring)}.chip.on{color:var(--fg);border-color:#52525b}
.legend{display:flex;gap:20px;flex-wrap:wrap;font-size:12px;color:var(--dim);margin:0 0 12px}.legend span{display:inline-flex;gap:8px;align-items:center}
svg{display:block;width:100%;overflow:visible;font-family:var(--mono)}
.scroll{overflow-x:auto}
.note{color:var(--dim);font-size:12px;padding:0 16px 16px;line-height:1.6}
nav>details{position:relative;margin:0;border:0;background:transparent}
nav>details>summary{list-style:none;border-radius:0}
nav>details>summary::after{content:"⌄";margin-left:8px;float:none}
nav>details[open]>summary{border-bottom:2px solid var(--line)}
.ops-menu{position:absolute;right:0;top:100%;min-width:200px;padding:6px;background:var(--card);border:1px solid var(--ring);border-radius:var(--r);box-shadow:0 12px 30px #0009}
.ops-menu a{display:block;border:0;border-radius:4px;padding:10px 12px}.ops-menu a.on{background:#18181b}
.page-intro{margin:0 0 24px;max-width:780px}.eyebrow{color:var(--mut);font-size:12px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:8px}
h1{font-size:clamp(26px,4vw,34px);font-weight:600;letter-spacing:-.035em;line-height:1.2;margin:0 0 10px}
.page-intro p{color:var(--mut);margin:0;line-height:1.65}.section-gap{margin-top:28px}
.evidence-status{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;padding:18px;margin-bottom:16px}.evidence-status p{margin:6px 0 0;color:var(--mut)}
.tech-body{padding:16px}.tech-body>details:first-child{margin-top:0}.tech-body pre{overflow-wrap:anywhere;white-space:pre-wrap;font:12px/1.6 var(--mono)}
a:focus-visible,button:focus-visible,summary:focus-visible,tr[tabindex]:focus-visible{outline:2px solid var(--run);outline-offset:3px}
.kpi[aria-expanded=true]{border-color:#71717a}
@media(max-width:520px){.bar{flex-wrap:wrap;gap:6px 10px;padding-top:10px;padding-bottom:10px}.upd{font-size:11px}.env{font-size:11px}nav{gap:0}nav a,nav>details>summary{font-size:13px;padding:10px 7px}.page-intro{margin-bottom:20px}.ops-menu{right:0;min-width:185px}.tech-body{padding:12px}.stats{gap:18px}.cid{white-space:normal;overflow-wrap:anywhere}}
@media(max-width:720px){.bar,main{padding-left:16px;padding-right:16px}nav{padding:0 8px}.trunc{max-width:180px}}
</style></head><body>
__BENCHMAXXER_SIDEBAR__
<header class=panel-topbar><div class=bar><button type=button id=sidebar-toggle aria-controls=panel-sidebar aria-expanded=false aria-label="Open navigation">☰</button><span class=panel-crumb>BENCHMARK / <b id=panel-page-label>Overview</b></span><span class=env id=env>Saved evidence</span><span class=upd id=upd role=status>Fetching panel data…</span><div class=panel-header-actions><a href="/#overview" data-h="#overview">Cohort</a><button type=button id=panel-refresh>Refresh evidence</button></div></div></header>
<main>
<section class=tab id=tab-overview aria-label="Benchmark overview">
 <div class="page-intro overview-intro"><h1>Benchmark overview</h1><p>Exact recorded evidence, correctness gates and comparison readiness.</p></div>
 <div id=benchmark-overview>Loading benchmark evidence…</div>
</section>
<section class=tab id=tab-operations aria-label="Production operations">
 <div class=page-intro><div class=eyebrow>Operations / separate evidence</div><h1>Production health.</h1><p>Production smoke, rollout and machine telemetry are operational context. They do not certify the native benchmark bank or its correctness gate.</p></div>
 <div class=h><h2>Live health and rollout</h2><span class=s>Each source keeps its own measurement time</span></div>
 <div class=kpis>
  <button class=kpi data-d=pw><div class=l><span class=dot id=kd_fail></span>Failed sandbox starts</div><div class=v id=k_fail>—</div><div class=c id=kc_fail>&nbsp;</div>
   <div class=x>Recorded failure rate in the snapshot's own window. Current evidence below 0.5% is within the observed target; stale, missing or empty samples are not a health pass.</div></button>
  <button class=kpi data-d=d_syn><div class=l><span class=dot id=kd_syn></span>Production smoke subset</div><div class=v id=k_syn>—</div><div class=c id=kc_syn>&nbsp;</div>
   <div class=x>A small safety subset on production every 15 min. These smoke probes are NOT the total benchmark catalog or the deep-load campaign.</div></button>
  <button class=kpi data-d=d_can><div class=l><span class=dot id=kd_can></span><span id=kl_can>New host version on trial</span><span class=kb id=kb_can></span></div><div class=v id=k_can>—</div><div class=c id=kc_can>&nbsp;</div>
   <div class=x id=kx_can>One production host runs the new version for 24 h before the rest get it.</div></button>
  <button class=kpi data-d=d_twin><div class=l><span class=dot id=kd_twin></span>Test machine</div><div class=v id=k_twin>—</div><div class=c id=kc_twin>&nbsp;</div>
   <div class=x>A copy of a production host where every change is timed against production's version before it ships.</div></button>
  <button class=kpi data-d=d_dev><div class=l><span class=dot id=kd_dev></span>Broken by the latest development deploy</div><div class=v id=k_dev>—</div><div class=c id=kc_dev>&nbsp;</div>
   <div class=x>Checks that passed before the newest Development deploy and fail after it. Healthy: 0.</div></button>
  <button class=kpi data-d=d_alerts><div class=l><span class=dot id=kd_alerts></span>Needs attention</div><div class=v id=k_alerts>—</div><div class=c id=kc_alerts>&nbsp;</div>
   <div class=x>Problems a person should look at now, each linked to where it comes from. Healthy: 0.</div></button>
 </div>
 <div class="sm dim" id=hint style="margin-top:12px">Select a card to see what is behind the number.</div>
 <div class=detail id=detail><div id=pw></div><div id=d_syn></div><div id=d_can></div><div id=d_twin></div><div id=d_dev></div><div id=d_alerts></div></div>
</section>
<section class=tab id=tab-findings><div class=h><h2>Findings</h2><span class=s id=fd_s></span></div><p class=lead id=fd_about></p><div class=legend id=fd_leg></div><div id=fd_chips class=chips></div><div id=findlist></div></section>
<section class=tab id=tab-wins><div class=h><h2>Changes on their way to users</h2><span class=s id=wins_s></span></div>
 <p class=lead>Every change that made Platinum faster or fixed a problem, from its speed test to production. A change ships in steps: merged, then <span class=term title="A copy of production used to try a release before customers get it.">staging</span>, then production; host changes then go through a 24-hour <span class=term id=t_canary>trial on one host</span>.</p><div id=winlist></div></section>
<section class=tab id=tab-tests aria-label="Benchmark tests">
 <div class=page-intro><h1>Test inventory</h1><p>Every native variant, standalone check and suite command. Definitions, recorded observations and qualified passes remain separate.</p></div>
 <div id=benchmark-tests>Loading test evidence…</div>
 <details id=other-protocols class=benchmark-summary><summary>Other protocols and historical receipts</summary><div class=tech-body>
 <details id=scheduled-tests class=section-gap><summary>Scheduled and production smoke checks · separate from native benchmark coverage <span class=dim id=giga_s></span></summary><div class=tech-body>
  <p class=lead>These are actual historical scheduled results. Production runs only a small smoke subset every 15 min, not the native catalog. A legacy or smoke pass cannot certify newly added definitions; recorded results may be stale.</p><div id=giga></div>
  <details id=scheduled-failures><summary>Recorded failures <span class=dim id=gf_n></span></summary><div class=scroll id=giga_fail></div></details>
  <details id=scheduled-areas><summary>Results by area <span class=dim id=gc_n></span></summary><div class=scroll id=giga_cat></div></details>
  <details id=scheduled-starts><summary>Start times <span class=dim id=gs_n></span></summary><div class=scroll id=giga_sk></div></details>
 </div></details>
 <details id=technical-inventory><summary>Technical registry · definitions, not run results</summary><div class=tech-body id=inventory>Loading the complete benchmark inventory…</div></details>
 <details id=historical-campaign><summary>Historical correctness campaign · separate from the native bank</summary><div class=tech-body id=campaign>Loading campaign receipts…</div></details>
 <details id=measurement-receipts><summary>Independent measurement receipts · actual recorded metrics</summary><div class=tech-body id=measurements>Loading detailed measurement receipts…</div></details>
 </div></details>
</section>
<section class=tab id=tab-e2e aria-label="End-to-end evidence">
 <div class=page-intro><h1>End-to-end evidence</h1><p>Canonical product journeys and actual under-load workflow repetitions. Neither borrows certification from a unit test or a native case count.</p></div>
 <div id=benchmark-e2e>Loading end-to-end inventory…</div>
</section>
<section class=tab id=tab-eval aria-label="Benchmark metrics">
 <div class=page-intro><h1>Metrics and optimization</h1><p>Recorded run time-series first. Whole-window summary measurements and the blocked optimization contract remain separately auditable below.</p></div>
 <div id=benchmark-metrics>Loading recorded metrics…</div>
 <details id=evaluator-history class=section-gap><summary>Evaluator integrity and historical A/B ratings · separate protocol</summary><div class=tech-body>
 <div class=h><h2>Evaluator self-check</h2><span class=s id=meta_eval_s></span></div><div id=meta_eval></div>
 <div class=h><h2>Paired candidate ratings</h2><span class=s id=lb_s></span></div>
 <p class=lead>Historical alternating candidate/reference rounds. The <span class=term id=t_score>user-weighted speed score</span> is not the native bank's gated worst-load objective.</p><div id=lb></div>
 <details id=rating-method><summary>Rating method, gates and scope</summary><div class=note id=lbhow style="padding-top:12px"></div></details>
 </div></details>
</section>
<section class=tab id=tab-twin>
 <div class=h><h2>Timing production's own code</h2><span class=s id=suite_s></span></div>
 <p class=lead>Every 3 h the test machine times the code production runs today. A jump here means the platform or the machine changed, not a candidate.</p><div id=suite></div>
 <div class=h><h2>Test machine's control plane, live</h2><span class=s>updated every 2 s</span></div><div id=sut class=card></div>
 <div class=h><h2>Does the test machine predict production?</h2></div>
 <p class=lead>Each step of a create, timed on the test machine and projected to production's 48 cores, next to what production measures.</p><div id=fidelity></div>
 <div class=h><h2>Test runs</h2><span class=s id=runs_s></span></div><div id=runs></div>
 <details><summary>Start-time spread and breaking point</summary><div class="grid2 pad"><div><div class="sm muted">How long sandboxes took to be ready, latest run</div><svg id=cdf viewBox="0 0 640 200"></svg><div class="sm dim" id=cdfleg></div></div><div><div class="sm muted">More sandboxes at once, until it breaks</div><svg id=knee viewBox="0 0 640 200"></svg><div class="sm dim" id=kneetxt></div></div></div></details>
 <details><summary>Automatic tuning (simulation)</summary><div id=opt></div></details>
 <details><summary>Code changes proposed by the AI</summary><div id=props></div></details>
 <details><summary>A/B experiments</summary><div id=exps></div></details>
</section>
</main>
<script>
const LBL=__LABELS__;
const $=i=>document.getElementById(i);
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const L=v=>Array.isArray(v)?v.length:(+v||0);
const f0=v=>v==null||isNaN(v)?'—':Math.round(v).toLocaleString();
const sec=ms=>ms==null||isNaN(ms)?'—':ms<1000?Math.round(ms)+' ms':(ms/1000).toFixed(ms<10000?1:0)+' s';
const sha=s=>String(s||'').replace('git:','').slice(0,9);
const ago=ts=>{if(!ts)return null;const m=Math.round((Date.now()/1000-ts)/60);return m<1?'just now':m<60?m+' min ago':Math.round(m/60)+' h ago';};
const mins=ts=>ts?(Date.now()/1000-ts)/60:1e9;
const OP_MAX_AGE_MIN={snapshot:180,prod:45,'prod-journey':150};
function evidenceAge(ts,limit,now=Date.now()/1000){
 if(typeof ts!=='number'||!Number.isFinite(ts)||ts<=0)return {state:'unavailable',minutes:null};
 if(ts>now)return {state:'clock',minutes:null};
 const minutes=(now-ts)/60;
 return {state:minutes>limit?'stale':'fresh',minutes};
}
function runTimestamp(run){
 const m=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(?:-|$)/.exec(typeof run==='string'?run:'');
 if(!m)return null;
 const parts=m.slice(1).map(Number),date=new Date(Date.UTC(parts[0],parts[1]-1,...parts.slice(2)));
 const actual=[date.getUTCFullYear(),date.getUTCMonth()+1,date.getUTCDate(),date.getUTCHours(),date.getUTCMinutes(),date.getUTCSeconds()];
 return actual.every((value,i)=>value===parts[i])?date.getTime()/1000:null;
}
const runAge=r=>{const ts=runTimestamp(r);return ts===null?null:(Date.now()/1000-ts)/60;};
function productionHealth(pw,now=Date.now()/1000){
 const fl=pw?.failures||{},age=evidenceAge(pw?.ts,OP_MAX_AGE_MIN.snapshot,now);
 const validCounts=Number.isSafeInteger(fl.failed)&&Number.isSafeInteger(fl.total)&&fl.failed>=0&&fl.total>=fl.failed;
 const validWindow=typeof pw?.hours==='number'&&Number.isFinite(pw.hours)&&pw.hours>0;
 const ratePct=validCounts&&fl.total>0?100*fl.failed/fl.total:null;
 const state=!validCounts||!validWindow?'invalid':age.state!=='fresh'?age.state:fl.total===0?'empty':'fresh';
 return {state,snapshotState:age.state,minutes:age.minutes,ratePct,validCounts,validWindow,healthy:state==='fresh'&&ratePct<.5,
  severity:state!=='fresh'?'warn':ratePct>1?'bad':ratePct>=.5?'warn':'ok'};
}
function smokeTargetHealth(id,value,now=Date.now()/1000){
 const age=evidenceAge(runTimestamp(value?.run),OP_MAX_AGE_MIN[id],now);
 const countFields=!!value&&['pass','fail','error','skip'].every(k=>Number.isSafeInteger(value[k])&&value[k]>=0);
 const total=countFields?value.pass+value.fail+value.error+value.skip:null,validCounts=countFields&&Number.isSafeInteger(total);
 const state=!value?'unavailable':!validCounts?'invalid':age.state!=='fresh'?age.state:total===0?'empty':value.fail+value.error?'failed':value.skip?'unproven':'fresh';
 return {id,value,state,minutes:age.minutes,validCounts,total,healthy:state==='fresh'};
}
function smokeHealth(targets,now=Date.now()/1000){
 const rows=['prod','prod-journey'].map(id=>smokeTargetHealth(id,targets?.[id],now));
 const known=rows.filter(row=>row.validCounts),passed=known.reduce((n,row)=>n+row.value.pass,0),total=known.reduce((n,row)=>n+row.total,0);
 const safeTotals=Number.isSafeInteger(passed)&&Number.isSafeInteger(total),healthy=safeTotals&&rows.every(row=>row.healthy);
 const state=!safeTotals?'unavailable':healthy?'fresh':rows.some(row=>row.state==='failed')?'failed':rows.some(row=>row.state==='stale')?'stale':rows.some(row=>row.state==='clock')?'clock':rows.some(row=>row.state==='unproven')?'unproven':'unavailable';
 return {rows,state,healthy,severity:state==='failed'?'bad':healthy?'ok':'warn',
  passed:safeTotals?passed:null,total:safeTotals?total:null,
  complete:safeTotals&&known.length===rows.length,oldestMinutes:rows.every(row=>row.minutes!==null)?Math.max(...rows.map(row=>row.minutes)):null};
}
const agoMin=a=>a==null?'—':a<60?Math.round(a)+' min ago':Math.round(a/60)+' h ago';
const hm=ts=>ts?new Date(ts*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):'—';
const utc=t=>t?new Date(t*1000).toISOString().slice(5,16).replace('T',' ')+' UTC':'—';
const pct=v=>v==null?'—':`<span class="${v>0?'t-ok':v<0?'t-bad':''}">${v>0?'+':''}${(+v).toFixed(1)}%</span>`;
const dotc=s=>`<span class="dot ${s||''}"></span>`;
const badge=(t,s)=>`<span class="badge ${s||''}">${esc(t)}</span>`;
const empty=t=>`<div class="card empty">${esc(t)}</div>`;
const cid=c=>`<span class=cid>${esc(c)}</span>`;
const term=(text,key)=>`<span class=term title="${esc((LBL.terms||{})[key]||'')}">${esc(text)}</span>`;
const lc=s=>s&&/^[A-Z][a-z]/.test(s)?s[0].toLowerCase()+s.slice(1):s;
const joinAnd=a=>a.length<2?(a[0]||''):a.slice(0,-1).join(', ')+' and '+a[a.length-1];
const stat=(l,v,cap,cls)=>`<div class=stat><div class=l>${l}</div><div class="v ${cls||''}">${v}</div>${cap?`<div class=cap>${cap}</div>`:''}</div>`;
// table: head items are 'Label', ['Label'] (right-aligned) or {t:'Label',d:'what it means',n:1}
const th=h=>{if(typeof h==='string')return `<th>${h}</th>`;if(Array.isArray(h))return `<th class=n>${h[0]}</th>`;return `<th class="${h.n?'n':''}" ${h.d?`title="${esc(h.d)}"`:''}><span>${h.t}</span></th>`;};
const tbl=(head,rows,cls,w)=>`<div class="card scroll ${cls||''}"><table${w?' class=fixed':''}>${w?`<colgroup>${w.map(x=>`<col${x?` style="width:${x}"`:''}>`).join('')}</colgroup>`:''}<thead><tr>${head.map(th).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
let D={}, TAB='overview', OPEN=null, WF=null, FS=null, EXP=new Set();

// ---------------- plain names: never a code alone ----------------
const humanize=s=>{s=String(s||'').replace(/[._]+/g,' ').trim();return s?s[0].toUpperCase()+s.slice(1):s;};
const wfName=id=>((LBL.workflows||{})[id]||{}).name;
const loadName=id=>((LBL.loads||{})[id]||{}).name;
function cellH(c){const m=/^(W\d+)\s*[×x]\s*(C\d+)$/.exec(c||'');if(!m)return esc(c);return `${esc(wfName(m[1])||'user task')}, ${esc(m[2]==='C0'?'no load':'under '+lc(loadName(m[2])||'a load'))}${cid(c)}`;}
const gradeName=g=>((LBL.grades||{})[g]||{}).name||g;
const gradeH=g=>{const x=(LBL.grades||{})[g];return x?`<span class="t-${x.tone}">${esc(x.name)}</span>`:esc(g);};
const ckText=id=>(LBL.checks||{})[id]||humanize(String(id||'').split('.').slice(-1)[0]);
const ckH=id=>`${codesH(ckText(id))}${cid(id)}`;
const tgtName=t=>((LBL.giga_targets||{})[t]||{}).name||humanize(t);
const tgtPhrase=t=>((LBL.giga_targets||{})[t]||{}).phrase||lc(tgtName(t));
const cap1=s=>s?s[0].toUpperCase()+s.slice(1):s;
const skName=k=>{const b=k.replace(/_(ttfc|api)$/,''),s=k.endsWith('_api')?' (API answer)':k.endsWith('_ttfc')?'':'';return ((LBL.start_kinds||{})[b]||humanize(b))+s;};
const suiteName=s=>(LBL.suite_scenarios||{})[s]||humanize(s);
const causeName=c=>(LBL.causes||{})[c]||humanize(c);
const phaseName=p=>(LBL.phases||{})[p]||humanize(p);
function verdictName(v){const x=(LBL.verdicts||{})[v];return x?x.name:String(v||'').toLowerCase();}
function verdictTone(v){const x=(LBL.verdicts||{})[v];return x?x.tone:'';}
function nextPlain(n){n=String(n||'');for(const [k,v] of (LBL.next||[]))if(n.startsWith(k)){const u=/until (\d{4}-\d\d-\d\d \d\d:\d\d) UTC/.exec(n);return v+(u?` until ${u[1].slice(5)} UTC`:'');}return n;}
// a raw code inside free text (an error message, a reason) gets its name next to it
const codesH=s=>esc(s).replace(/\b(W\d{1,2})\s*[×x]\s*(C\d{1,2})\b/g,(m)=>cellH(m.replace(/\s/g,''))).replace(/\b(W\d{1,2})\b/g,(m,c)=>wfName(c)?`${esc(wfName(c))}${cid(c)}`:m).replace(/\b(C\d{1,2})\b/g,(m,c)=>loadName(c)?`${esc(c==='C0'?'no load':loadName(c))}${cid(c)}`:m);
function prTitle(pr,fallback){const f=((D.findings||{}).items||[]).find(x=>(x.prs||[]).includes(pr));if(f)return f.title;
 const cut=String(fallback||'').length>=70;  // ship.py keeps the first 70 characters of a PR title
 let t=String(fallback||'').replace(/^\w+(\([^)]*\))?!?:\s*/,'');if(cut)t=t.replace(/[\s—,(-]+\S*$/,'')+'…';return t?t[0].toUpperCase()+t.slice(1):'';}
function candName(e){const id=String(e.id||'');
 if(e.pr){const t=prTitle(e.pr,'');if(t)return t;}
 let m;if((m=/^release-prod-(\w+?)(-confirm)?$/.exec(id)))return `Release check of the production version ${m[1]}`+(m[2]?', repeated':'');
 if((m=/^release-main\d*-(\w+?)(-confirm)?$/.exec(id)))return `Release check of the main branch at ${m[1]}`+(m[2]?', repeated':'');
 if(/^bench-autoeng-/.test(id))return 'Automatically tuned build of the host software';
 if(id==='redteam-noop')return "Control run with production's own version";
 if((m=/^stack-(\d+)-on-(\w+)$/.exec(id)))return `Change #${m[1]} stacked on version ${m[2]}`;
 if((m=/^bisect-(\w+)-(\w+)$/.exec(id)))return `Narrowing down a slowdown (${m[1]}, version ${m[2]})`;
 m=/^gh-(?:(fix|perf|feat)-)?(.+?)-[0-9a-f]{7}(?:-r\d+)?$/.exec(id);if(m)return humanize(m[2].replace(/-/g,' '));
 return humanize(id.replace(/-/g,' '));}
// a continuity reason ("gap 1382 ms > 1000 ms budget", "resume_3 13034 ms vs C0 1441 ms (> 2.0×)", "start -> HTTP 503: {'error': ...}") in words
const ckShort=id=>ckText(id).split(/[:;(]/)[0].trim().replace(/[.,]$/,'');
const opWords=o=>(LBL.ops||{})[o]||String(o||'').replace(/_/g,' ');
function reasonWords(r){return String(r||'').split(/;\s+/).map(seg=>{let m;
  if((m=/^gap (\d+) ms(?: > (\d+) ms budget)?/.exec(seg)))return `froze for ${sec(+m[1])}${m[2]?` (the limit is ${sec(+m[2])})`:''}`;
  if((m=/^(\w+) (\d+) ms vs C0 (\d+) ms \(> ([\d.]+)×\)/.exec(seg)))return `${cap1(opWords(m[1]))} took ${sec(+m[2])}, ${(m[2]/m[3]).toFixed(1)}× its ${sec(+m[3])} with no load (the limit is ${m[4]}×)`;
  const c=/^([a-z_]+\.[a-z_.]+):\s/.exec(seg),pre=c?ckShort(c[1])+': ':'',rest=c?seg.slice(c[0].length):seg;
  if((m=/^(.*?)\s*(?:->|→)\s*HTTP (\d{3}):?\s*\{?'error':\s*'([^']+)'/.exec(rest)))return `${pre}${m[1]?cap1(opWords(m[1].split(' ')[0]))+': ':''}the platform answered "${m[3]}" (HTTP ${m[2]})`;
  return pre+rest;}).join('; ');}
function gateReason(w){let m;const met=x=>({create:'create time',fetch:'download from storage',restore:'restore time',warm:'warm start',start:'start time'})[x]||x;
 if((m=/^(\w+) measured (\d+) h < (\d+) h$/.exec(w)))return `${humanize(met(m[1]))}: measured for ${m[2]} h, needs ${m[3]} h`;
 if((m=/^primary (\w+) CI upper ([+-][\d.]+)% > ([+-][\d.]+)%$/.exec(w)))return `${humanize(met(m[1]))} (what the change should improve): could still be up to ${m[2].replace('+','')}% slower; the limit is ${m[3].replace('+','')}%`;
 if((m=/^secondary (\w+) ([+-][\d.]+)% CI upper ([+-][\d.]+)%/.exec(w)))return `${humanize(met(m[1]))} (side effect): ${(+m[2])<0?Math.abs(+m[2])+'% faster':m[2].replace('+','')+'% slower'} on average, but could be up to ${m[3].replace('+','')}% slower; the limit is 15%`;
 if((m=/^primary (\w+) not measured$/.exec(w)))return `${humanize(met(m[1]))} has not been measured yet`;
 return w;}

function spark(vals,w,h,color){vals=vals||[];const good=vals.filter(v=>v!=null&&Number.isFinite(+v));if(!good.length)return '';const lo=Math.min(...good),hi=Math.max(...good),r=(hi-lo)||1;let d='',points='',active=false;
 vals.forEach((v,i)=>{if(v==null||!Number.isFinite(+v)){active=false;return;}const x=(2+i/Math.max(1,vals.length-1)*(w-4)).toFixed(1),y=(h-3-(v-lo)/r*(h-6)).toFixed(1);d+=active?'H'+x+'V'+y:'M'+x+','+y;active=true;points+=`<rect x=${x-1} y=${y-1} width=2 height=2/>`;});
 return `<svg viewBox="0 0 ${w} ${h}" style="width:${w}px;max-width:100%;height:${h}px;overflow:visible;font-family:var(--mono)" role=img aria-label="Observed sequence; range ${lo} to ${hi}; gaps are unmeasured"><title>Observed sequence · min ${lo} · max ${hi} · left to right in recorded order</title><g fill="${color||'#c58b58'}"><path d="${d}" fill=none stroke="${color||'#c58b58'}" stroke-width=1 stroke-linejoin=miter stroke-linecap=butt vector-effect=non-scaling-stroke />${points}</g></svg>`;}
function cdf(series,w,h){const all=series.flatMap(s=>s.vals);if(!all.length)return `<text x=8 y=20 fill="var(--mut)" font-size=12>No test run yet.</text>`;
 const hi=Math.max(...all)*1.05||1,P=48;let out='<g style="font-family:var(--mono)">';
 for(let k=0;k<=2;k++){const x=P+k/2*(w-P-16);out+=`<text x=${x} y=${h-6} fill="var(--mut)" font-size=11 text-anchor=${k===0?'start':k===2?'end':'middle'}>${Math.round(hi*k/2)} ms</text>`;}
 for(const q of [0.5,0.95]){const y=12+(1-q)*(h-40);out+=`<line x1=${P} x2=${w-16} y1=${y} y2=${y} stroke="var(--line)" shape-rendering=crispEdges /><text x=2 y=${y+4} fill="var(--mut)" font-size=11>${q===0.5?'50%':'95%'}</text>`;}
 for(const s of series){if(!s.vals.length)continue;const v=[...s.vals].sort((a,b)=>a-b);let d=`M${P},${h-28}`;
  v.forEach((x,i)=>{d+=`H${(P+x/hi*(w-P-16)).toFixed(1)}V${(12+(1-(i+1)/v.length)*(h-40)).toFixed(1)}`;});
  out+=`<path d="${d}" fill=none stroke="${s.color}" stroke-width=1 stroke-linejoin=miter stroke-linecap=butt vector-effect=non-scaling-stroke />`;}
 return out+'</g>';}
function kneeChart(rows,knee,w,h){if(!rows||!rows.length)return `<text x=8 y=20 fill="var(--mut)" font-size=12>No breaking-point test yet.</text>`;
 const P=72,R=54,values=rows.map(r=>r.ready_p95).filter(v=>v!=null&&Number.isFinite(+v)),ymax=Math.max(...values,1)*1.1,cs=rows.map(r=>r.concurrency),cmin=Math.min(...cs),cmax=Math.max(...cs);
 const X=i=>P+(cmax===cmin?0.5:(cs[i]-cmin)/(cmax-cmin))*(w-P-R),Y=v=>16+(1-v/ymax)*(h-48),S=v=>16+(1-v)*(h-48);
 let out='<g style="font-family:var(--mono)">';
 for(const q of [0,0.5,1]){const y=S(q);out+=`<line x1=${P} x2=${w-R} y1=${y} y2=${y} stroke="var(--line)" shape-rendering=crispEdges /><text x=${P-8} y=${y+4} text-anchor=end fill="var(--mut)" font-size=11>${Math.round(ymax*q)} ms</text><text x=${w-R+8} y=${y+4} fill="var(--mut)" font-size=11>${q*100}%</text>`;}
 rows.forEach((r,i)=>{if(i===0||i===rows.length-1||rows.length<=5)out+=`<text x=${X(i)} y=${h-7} fill="var(--mut)" font-size=11 text-anchor=${i===0?'start':i===rows.length-1?'end':'middle'}>${r.concurrency}</text>`;});
 for(const [key,Yv,color,dash] of [['ready_p95',Y,'#c58b58',false],['success_rate',S,'var(--mut)',true]]){let d='',active=false,points='';rows.forEach((r,i)=>{const v=r[key];if(v==null||!Number.isFinite(+v)){active=false;return;}const x=X(i),y=Yv(v);d+=active?`H${x}V${y}`:`M${x},${y}`;active=true;points+=`<rect x=${x-2} y=${y-2} width=4 height=4 fill="${r.broke?'var(--bad)':color}"><title>${r.concurrency} at once · ${key}: ${v}</title></rect>`;});out+=`<path d="${d}" fill=none stroke="${color}" stroke-width=1 stroke-linejoin=miter stroke-linecap=butt ${dash?'stroke-dasharray="4 3"':''}/>${points}`;}
 rows.forEach((r,i)=>{if(r.concurrency===knee)out+=`<line x1=${X(i)} x2=${X(i)} y1=16 y2=${h-32} stroke="var(--warn)" stroke-dasharray="3 3"/><text x=${X(i)+(X(i)>w/2?-4:4)} y=12 text-anchor=${X(i)>w/2?'end':'start'} fill="var(--warn)" font-size=11>limit</text>`;});
 return out+`<text x=${w/2} y=${h-21} text-anchor=middle fill="var(--mut)" font-size=11>concurrency</text></g>`;}

// ---------------- overview ----------------
function alerts(){const out=[];const pw=D.prodwatch||{},fl=pw.failures||{},gt=(D.giga||{}).targets||{},dr=D.devreg||{},ph=productionHealth(pw);
 const A=(sev,text,go,more)=>out.push({sev,text,go,more:more||[]});
 if(ph.ratePct>1)A(ph.state==='fresh'?'bad':'warn',`${ph.state==='fresh'?'Observed':'Recorded snapshot:'} ${ph.ratePct.toFixed(2)}% of new sandboxes failed to start (${fl.failed} of ${fl.total}); ${ph.state==='fresh'?'within the recorded window':'current health unproven'}`,'pw');
 (fl.dead||[]).forEach(x=>A(ph.snapshotState==='fresh'?'bad':'warn',`Recorded snapshot: every create failed on host ${x.host} with template ${x.tpl} (${x.failed} failed)`,'pw',[[`template kernel ${x.tk||'?'}`,`host kernel ${x.hk||'?'}`]]));
 (pw.hosts||[]).forEach(h=>{const severity=ph.snapshotState==='fresh'?'bad':'warn';
  if((h.disk_pct||0)>=88)A(severity,`Recorded host ${h.ip} disk: ${h.disk_pct}% full`,'pw');else if((h.disk_pct||0)>=80)A('warn',`Recorded host ${h.ip} disk: ${h.disk_pct}% full`,'pw');
  if(h.cordon)A('warn',`Recorded host ${h.ip} cordon: ${h.cordon}`,'pw');if(h.state&&h.state!=='ready')A('warn',`Recorded host ${h.ip} state: ${h.state}`,'pw');});
 smokeHealth(gt).rows.forEach(row=>{const x=row.value;
  if(x&&(x.fail||x.error))A(row.state==='failed'?'bad':'warn',`${cap1(tgtPhrase(row.id))} recorded ${x.fail+x.error} failing checks`,'d_syn',(x.failed||[]).map(f=>[f.check,f.detail]));
  if(!row.healthy&&row.state!=='failed')A('warn',`${cap1(tgtPhrase(row.id))}: ${row.state}${row.minutes!==null?` · recorded ${agoMin(row.minutes)}`:''}; no current passing verdict`,'d_syn');});
 if(L(dr.newly_failing))A('bad',`The latest development deploy ${sha(dr.sha_to)} broke ${L(dr.newly_failing)} check${L(dr.newly_failing)>1?'s':''}`,'d_dev#dev-newfail',dr.newly_failing.map(x=>[x.check,x.detail]));
 if(L(dr.continuity_worse))A('warn',`After development deploy ${sha(dr.sha_to)}, ${L(dr.continuity_worse)} user task${L(dr.continuity_worse)>1?'s':''} got worse`,'d_dev#dev-cont',dr.continuity_worse.map(x=>[x.cell,`${gradeName(x.prev)} → ${gradeName(x.now)}: ${(x.reasons||[]).map(reasonWords).join('; ')}`]));
 const su=(D.suite||{}).latest;if(su){Object.entries(su.regressions||{}).forEach(([n,r])=>{if(r&&r.flag&&!r.suppressed)A('bad',`Production's own code got ${(100*r.delta).toFixed(1)}% slower on the test machine: ${suiteName(n)}`,'#twin');});
  if((su.invalid||[]).length)A('warn',`The test machine itself changed, so its latest timings are not trusted: ${su.invalid.join('; ')}`,'#twin');}
 if(ph.state!=='fresh'&&Object.keys(pw).length)A('warn',`Production start-rate evidence: ${ph.state}${ph.minutes!==null?` · measured ${agoMin(ph.minutes)}`:''}; no current health verdict`,'pw');
 const wn=D.wins||{};if(wn.ts&&mins(wn.ts)>120)A('warn',`The changes table is stale (updated ${ago(wn.ts)})`,'#wins');
 const c=canary();if(c&&c.verdict==='BLOCKED'&&c.gate_ts&&Date.now()/1000>=c.gate_ts)A('warn',`The trial of host version ${sha(c.build)} has ended without passing the release check`,'d_can',(c.why||[]).map(w=>[gateReason(w),'']));
 return out;}
const SRC={pw:'Failed starts',d_syn:'Production smoke subset',d_can:'Trial',d_dev:'Development deploy','#twin':'Test machine','#wins':'Changes'};
function goTo(go){const i=go.indexOf('#'),t=i<0?go:go.slice(0,i),anchor=i<0?null:go.slice(i+1);
 if(!t){location.hash=anchor;return;}
 OPEN=t;try{history.replaceState(null,'','#operations:'+t);}catch(e){}show('operations');renderOperations();enhanceRows();
 const el=anchor?$(anchor):$(t);if(el&&el.scrollIntoView)el.scrollIntoView({block:'start',behavior:'instant'});}
function canary(){const wn=D.wins||{},hosts=Object.values(wn.hosts||{});
 if(wn.canary)return wn.canary;
 if(!hosts.length)return null;
 // a wins.json from before ship.py wrote `canary`: the prod CP's build on the host agents, undated
 const on=hosts.filter(h=>h.sha&&String(wn.cp||'').startsWith(h.sha)).map(h=>h.ip).sort();
 return {build:wn.cp,hosts:on,total:hosts.length,state:!on.length?'none':on.length===hosts.length?'rolled':'soaking',since:null,gate_ts:null,verdict:null,why:[],undated:true};}
const left=t=>{const m=Math.round((t-Date.now()/1000)/60);return m<=0?'due':m<60?m+' min':Math.floor(m/60)+' h '+String(m%60).padStart(2,'0')+' m';};
function canaryNow(c){if(!c)return null;let st=c.state;if(st==='soaking'&&c.gate_ts&&Date.now()/1000>=c.gate_ts)st=c.verdict==='BLOCKED'?'blocked':c.verdict==='PASS'?'pass':'measure';return st;}
function setK(k,v,c,s){$('k_'+k).textContent=v;$('kc_'+k).textContent=c||'\u00a0';const d=$('kd_'+k);if(d)d.className='dot '+(s||'');}
function renderOperations(){const pw=D.prodwatch||{},fl=pw.failures||{},gt=(D.giga||{}).targets||{},wn=D.wins||{},lb=D.leaderboard||{},dr=D.devreg||{},ph=productionHealth(pw),syn=smokeHealth(gt);
 const recorded=ph.validCounts?`${fl.failed} of ${fl.total.toLocaleString()} recorded starts${ph.ratePct!==null?` (${ph.ratePct.toFixed(2)}%)`:''}`:'Failure counts unavailable';
 const windowText=ph.validWindow?`${pw.hours} h observation window`:'Observation window unavailable';
 setK('fail',ph.state==='fresh'?ph.ratePct.toFixed(2)+'%':ph.state==='stale'?'Stale':ph.state==='empty'?'No samples':ph.state==='clock'?'Clock mismatch':'Unavailable',
  `${ph.minutes!==null?'Measured '+agoMin(ph.minutes):'Measurement time unproven'} · ${recorded} · ${windowText}`,ph.severity);
 const scope=syn.rows.map(row=>`${lc(tgtName(row.id).replace('Production, ',''))}: ${row.validCounts?`${row.value.pass}/${row.total}`:'unavailable'} (${row.state})`).join(' · ');
 setK('syn',syn.healthy||syn.state==='failed'?`${syn.passed}/${syn.total} smoke probes`:syn.state==='stale'?'Stale':syn.state==='clock'?'Clock mismatch':syn.state==='unproven'?'Incomplete':'Unavailable',
  (syn.oldestMinutes!==null?`Oldest required report ${agoMin(syn.oldestMinutes)} · `:'')+scope,syn.severity);
 const hosts=Object.values(wn.hosts||{});
 if(hosts.length){const c=canary();
  const st=canaryNow(c),hs=(c.hosts||[]).join(', ');
  const cap=st==='none'?`No host runs production's newest host version ${sha(c.build)} yet.`:st==='rolled'?`Version ${sha(c.build)} is on all ${c.total} hosts.`:
   `${sha(c.build)} · ${hs} · ${c.since?utc(c.since).slice(0,-4):'since unknown'} → ${c.gate_ts?utc(c.gate_ts):'result time unknown'}`;
  setK('can',{soaking:c.gate_ts?left(c.gate_ts)+' left':'on trial',pass:'Cleared',rolled:'Rolled out',blocked:'Not cleared',measure:'Result due',none:'No trial'}[st]||st,cap,{soaking:'run',pass:'ok',rolled:'ok',blocked:'warn',measure:'warn'}[st]||'');
  $('kl_can').textContent='New host version on trial';
  $('kx_can').textContent=st==='soaking'||st==='measure'||st==='blocked'||st==='pass'?`One production host runs the new version for 24 h before the rest get it; result at ${c.gate_ts?utc(c.gate_ts).slice(6):'—'}.`:'One production host runs a new version for 24 h before the rest get it. No trial is running.';
  const kb=$('kb_can');kb.textContent=c.verdict==='BLOCKED'?'release check: not passed yet':c.verdict==='PASS'?'release check: passed':'';kb.className='kb '+(c.verdict==='BLOCKED'?'t-warn':c.verdict==='PASS'?'t-ok':'');
  kb.setAttribute('title',c.verdict==='BLOCKED'?(c.why||[]).map(gateReason).join('\n'):(LBL.terms||{})['release check']||'');}
 else setK('can','—','No rollout data yet (refreshed hourly).','');
 const nw=lb.now||{};
 if(nw.state==='rating')setK('twin','Testing a change',`${candName(nw)} · round ${nw.block} of ${nw.blocks} · done about ${hm(nw.eta)}`,'run');
 else if(nw.state)setK('twin','Idle',(lb.plan||[]).length?`next: ${candName(lb.plan[0])} at ${hm(lb.plan[0].start)}`:`next production timing at ${hm(lb.next_suite)}`,'');
 else setK('twin','—','No test-machine status yet.','');
 if(dr.ts){const n=L(dr.newly_failing);setK('dev',n?`${n} broke`:'Nothing broke',[L(dr.continuity_worse)?`but ${L(dr.continuity_worse)} user tasks got worse under load`:'',`${L(dr.newly_passing)} fixed`,`${L(dr.flaky)} flaky`,`deploy ${sha(dr.sha_to)}`].filter(Boolean).join(' · '),n?'bad':L(dr.continuity_worse)?'warn':'ok');}
 else setK('dev','—','No development deploy compared yet; the next deploy is compared automatically.','');
 const al=alerts(),nb=al.filter(a=>a.sev==='bad').length,available=!!(pw.ts||wn.ts||Object.keys(gt).length||dr.ts||lb.now?.state);
 setK('alerts',al.length?String(al.length):available?'0':'Unavailable',al.length?al[0].text+(al.length>1?` · +${al.length-1} more`:''):available?'No alerts in available operational sources; missing evidence is not a health pass.':'No operational snapshots available; no healthy state inferred.',nb?'bad':al.length?'warn':'');
 $('d_alerts').innerHTML=al.length?al.map(a=>`<div class=card style="margin-bottom:12px"><div class=alh>${dotc(a.sev)}<span>${esc(a.text)}</span><a class=go href="#" data-go="${esc(a.go)}">Open ${esc(SRC[a.go.split('#')[0]]||SRC[a.go]||'details')} →</a>${a.go.startsWith('d_dev')?`<a class=go href="/giga-dev-regressions.json${esc(location.search||'')}" target=_blank>raw data</a>`:''}</div>`+
   (a.more.length?`<table class=fixed style="min-width:0"><colgroup><col style="width:34%"><col></colgroup><tbody>${a.more.slice(0,12).map(([k,v])=>`<tr><td style="white-space:normal">${/^W\d+\s*[×x]/.test(k)?cellH(k):LBL.checks&&LBL.checks[k]?ckH(k):esc(k)}</td><td class=dim style="white-space:normal">${codesH(String(v||'').slice(0,400))}</td></tr>`).join('')}</tbody></table>${a.more.length>12?`<div class=note style="padding-top:8px">and ${a.more.length-12} more in the source</div>`:''}`:'')+`</div>`).join(''):empty(available?'No alerts in the available operational snapshots. Missing or stale evidence is not a health pass.':'Operational status unavailable. No healthy state inferred.');
 renderProd(); renderSyn(); renderCanary(); renderTwinNow(); renderDev();
 document.querySelectorAll('.kpi').forEach(b=>{const active=b.getAttribute('data-d')===OPEN;b.classList.toggle('on',active);b.setAttribute('aria-expanded',String(active));b.setAttribute('aria-controls',b.getAttribute('data-d'));});
 ['pw','d_syn','d_can','d_twin','d_dev','d_alerts'].forEach(id=>$(id).classList.toggle('on',id===OPEN));
 $('hint').style.display=OPEN?'none':'';}
function renderProd(){const pw=D.prodwatch||{};if(!Object.keys(pw).length){$('pw').innerHTML=empty('No production snapshot yet. It is taken every hour, read-only.');return;}
 const fl=pw.failures||{},dead=fl.dead||[],health=productionHealth(pw);
 $('pw').innerHTML=`<div class=card><p class="${health.state==='fresh'?'meta':'t-warn'}">Recorded snapshot · ${esc(health.state)} · ${health.minutes!==null?'measured '+esc(agoMin(health.minutes)):'measurement time unproven'}. ${health.state==='fresh'?'Observed window only; not benchmark correctness.':'Historical values below do not establish current health.'}</p><div class=stats>`+
  stat('Sandboxes created',f0(pw.creates_db),health.validWindow?`in the recorded ${pw.hours} h window`:'window unavailable')+
  stat('Typical start',sec(pw.p50),'half of all starts were faster')+
  stat('Slow starts, 1 in 10',sec(pw.p90),'1 in 10 starts took longer than this')+
  stat('1 in 100',sec(pw.p99),'the slowest 1%')+
  stat('1 in 1,000',sec(pw.p999),'the slowest 0.1%')+
  stat(`Slower than ${(pw.slow_ms||5000)/1000} s`,`${f0(pw.slow)} · ${typeof pw.slow_pct==='number'&&Number.isFinite(pw.slow_pct)?pw.slow_pct+'%':'unavailable'}`,'starts a user would notice')+
  stat('Failed',health.validCounts?`${fl.failed} of ${fl.total}`:'unavailable',health.state==='fresh'?'recorded rate; threshold 0.5%':'no current health verdict',health.state==='fresh'&&health.ratePct>1?'t-bad':'')+
  `</div><div class=note>Read-only snapshot. ${dead.length?`<span class=t-warn>Recorded all-create failures on ${dead.map(x=>esc(x.host+' with template '+x.tpl)).join(', ')}.</span>`:'No all-create failure group recorded; this is not a current fleet-health proof.'} Start time here is from the create request to the sandbox running; many of these sandboxes boot a full operating system.</div></div>`+
  `<div class=h><h2>Production hosts</h2></div>`+tbl(['Host','State',{t:'Disk used',d:'Over 80% is a warning, over 88% an alert: a full disk stops new sandboxes.'},{t:'Sandbox OS version',d:'The Linux kernel the host gives to new sandboxes. Must match the templates.'},{t:'Host software',d:'Version of the program that runs sandboxes on this host.'},{t:'Last check-in',d:'Seconds since this host last reported to the control plane. Over 60 s means trouble.',n:1}],(pw.hosts||[]).map(h=>
   `<tr><td class=mono>${esc(h.ip)}</td><td>${h.state==='ready'?'ready':badge(h.state,'warn')}${h.cordon?' '+badge('takes no new sandboxes','warn'):''}</td><td class="${h.disk_pct>=88?'t-bad':h.disk_pct>=80?'t-warn':''}">${h.disk_pct??'—'}%</td><td class="mono dim">${esc(h.guest_kernel||'not reported')}</td><td class=mono>${esc(sha(h.agent))}</td><td class=n>${h.hb_age_s} s ago</td></tr>`))+
  ((pw.causes||[]).length?`<div class=h><h2>Why slow starts were slow</h2><span class=s>starts over ${(pw.slow_ms||5000)/1000} s, by the step that took longest</span></div>`+tbl(['Step that took longest',{t:'Starts',n:1},{t:'Typical',d:'Median time of that step in those starts.',n:1},{t:'Worst',n:1},{t:'Share of all slow time',n:1}],(pw.causes||[]).map(c=>`<tr><td>${esc(causeName(c.cause))}${cid(c.cause)}</td><td class=n>${c.n}</td><td class=n>${sec(c.p50)}</td><td class=n>${sec(c.max)}</td><td class=n>${c.share_pct}%</td></tr>`)):'');}
function renderSyn(){const g=D.giga||{},gt=g.targets||{};const ts=Object.keys(gt).filter(t=>t==='prod'||t==='prod-journey').sort();
 if(!ts.length){$('d_syn').innerHTML=empty('No production smoke result yet. This small safety subset runs every 15 min.');return;}
 const ps=(g.prod_series||{}).timings||{};const pst=Object.keys(ps).filter(k=>k.endsWith('_ttfc')).sort();
 const fails=ts.filter(t=>t.startsWith('prod')).flatMap(t=>(gt[t].failed||[]).map(f=>[t,f]));
 const freshness=smokeHealth(gt);
 $('d_syn').innerHTML=`<p class="${freshness.healthy?'meta':'t-warn'}">Required smoke evidence: ${esc(freshness.state)}. Each target keeps its own age limit; skipped or missing probes are not passing evidence.</p>`+giTargets(ts,gt)+
  (pst.length?`<div class=h><h2>Production start times, last 24 h</h2></div><p class=lead>${term('Time until the first command runs','time until the first command runs')}, from the self-test's own sandboxes. Red when the slow end is more than twice its usual value over the last 7 days.</p>`+tbl(['What was started',{t:'Typical',d:'Half were faster.',n:1},{t:'Slow end, 1 in 10',d:'1 in 10 took longer than this.',n:1},{t:'Samples',n:1},{t:'Usual (7-day typical)',n:1}],pst.map(k=>{const v=ps[k],slow=v.base_runs>=12&&v.p90>2*v.base_median;
   return `<tr><td>${esc(skName(k))}${cid(k)}</td><td class=n>${sec(v.p50)}</td><td class="n ${slow?'t-bad':''}">${sec(v.p90)}</td><td class="n dim">${v.n}</td><td class="n dim">${sec(v.base_median)}</td></tr>`;})):'')+
  (fails.length?`<div class=h><h2>Recorded production smoke failures</h2></div>`+tbl(['Where','What the check proves','What went wrong'],fails.map(([t,f])=>`<tr><td>${esc(tgtName(t))}</td><td>${ckH(f.check)}</td><td class="dim trunc" title="${esc(f.detail)}">${codesH(f.detail)}</td></tr>`)):'');}
function giTargets(ts,gt){return tbl(['Where it runs',{t:'Passed',n:1},{t:'Failed',d:'The platform did not do what it promises.',n:1},{t:'Errors',d:'The check itself could not finish (often a busy host).',n:1},{t:'Skipped',d:'Not applicable to this place, or needs a feature that is off.',n:1},{t:'Last run',n:1}],ts.map(t=>{
 const x=gt[t],health=t==='prod'||t==='prod-journey'?smokeTargetHealth(t,x):null,a=health?health.minutes:runAge(x.run);
 const tone=health?(health.state==='failed'?'bad':health.healthy?'ok':'warn'):x.fail||x.error?'bad':'ok';
 const value=k=>health&&!health.validCounts?'unavailable':f0(x[k]);
 return `<tr><td>${dotc(tone)} ${esc(tgtName(t))} <span class="dim sm">${esc(((LBL.giga_targets||{})[t]||{}).does||'')}${health?' · '+esc(health.state):''}</span></td><td class=n>${value('pass')}</td><td class="n ${x.fail?'t-bad':''}">${value('fail')}</td><td class="n ${x.error?'t-bad':''}">${value('error')}</td><td class="n dim">${value('skip')}</td><td class="n dim">${agoMin(a)}</td></tr>`;}));}
function renderCanary(){const wn=D.wins||{},hosts=Object.values(wn.hosts||{}),c=canary();
 if(!hosts.length||!c){$('d_can').innerHTML=empty('No rollout data yet. It refreshes every hour.');return;}
 const st=canaryNow(c),on=new Set(c.hosts||[]);
 const gate=c.verdict==='BLOCKED'?`<span class=t-warn>not passed yet</span>`:c.verdict==='PASS'?`<span class=t-ok>passed</span>`:'<span class=dim>not measured</span>';
 $('d_can').innerHTML=`<div class=card><div class=stats>`+
  stat('Version on trial',`<span class=mono>${esc(sha(c.build))}</span>`,"production's newest host version")+
  stat('Hosts running it',on.size?`${on.size} of ${c.total}`:'none','the others keep their version, for comparison')+
  stat('On trial since',c.since?utc(c.since):'unknown',esc(c.since_src?'when its software was installed':c.undated?'not recorded in this snapshot':''))+
  stat('Result due',c.gate_ts?utc(c.gate_ts):'unknown',st==='soaking'?`${left(c.gate_ts)} from now`:'')+
  stat(term('Release check','release check'),gate,'must pass before every host gets it')+`</div>`+
  `<div class=note>The trial host's numbers are ${term('compared with the other hosts','compared with the other hosts')} over the same 24 hours. ${st==='soaking'?'The trial is still running.':st==='measure'?'The 24 hours are up: the comparison should be run now.':''}</div></div>`+
  ((c.why||[]).length?`<div class=h><h2>Why the release check has not passed</h2><span class=s>as last checked${(c.blocked_prs||[]).length?`, for ${c.blocked_prs.length} changes`:''}</span></div><div class="card list">${c.why.map(w=>`<div title="${esc(w)}">${dotc('warn')}<span>${esc(gateReason(w))}</span></div>`).join('')}</div>`:'')+
  `<div class=h><h2>Host software on each production host</h2></div>`+
  tbl(['Host','Version','Since',''],hosts.sort((a,b)=>String(a.ip).localeCompare(String(b.ip))).map(h=>`<tr><td class=mono>${esc(h.ip)}</td><td class=mono>${esc(sha(h.sha))}</td><td class=dim>${h.since?utc(h.since):'—'}</td><td>${on.has(h.ip)?`${dotc('run')} on trial (newest version)`:String(c.build||'').startsWith(h.sha)?'':'<span class=dim>older version</span>'}</td></tr>`));}
function renderTwinNow(){const lb=D.leaderboard||{},nw=lb.now||{},pl=lb.plan||[];
 $('d_twin').innerHTML=`<div class=card><div class=stats>`+
  (nw.state==='rating'?stat('Testing now',esc(candName(nw)),cid(nw.id))+stat('Round',`${nw.block} of ${nw.blocks}`,'each round times both versions')+stat('Timing',esc(suiteName(nw.scenario||'')),'what is being timed right now')+stat('Done about',hm(nw.eta),'local time')
   :stat('Testing now','nothing',nw.last?`last: ${esc(candName({id:nw.last}))}, ${esc(verdictName(nw.last_verdict))}`:'the queue is empty'))+
  stat("Next timing of production's code",hm(lb.next_suite),'every 3 h')+`</div></div>`+
  (pl.length?`<div class=h><h2>Waiting to be tested</h2><span class=s>${pl.length} in line</span></div>`+tbl(['Change',{t:'Starts about',n:1},{t:'Takes',n:1}],pl.map(p=>`<tr><td>${esc(candName(p))}${cid(p.id)}</td><td class=n>${hm(p.start)}</td><td class="n dim">${p.minutes} min</td></tr>`)):'');}
function renderDev(){const dr=D.devreg||{};if(!dr.ts){$('d_dev').innerHTML=empty('No development deploy compared yet. Each new deploy is checked and compared with the one before.');return;}
 $('d_dev').innerHTML=`<div class=card><div class=stats>`+
  stat('Newly broken',L(dr.newly_failing),'passed before this deploy, fail now',L(dr.newly_failing)?'t-bad':'')+
  stat('Fixed',L(dr.newly_passing),'failed before, pass now')+stat('Still broken',L(dr.known),'failing before and after')+
  stat('Flaky',L(dr.flaky),'pass and fail on retries')+stat('Timing changed',L(dr.drift),'faster or slower than usual')+
  stat('User tasks worse under load',L(dr.continuity_worse),'a task that kept working now does not',L(dr.continuity_worse)?'t-warn':'')+`</div>`+
  `<div class=note>Development deploy ${dr.compare?`<a href="${esc(dr.compare)}" target=_blank>${esc(sha(dr.sha_from))} → ${esc(sha(dr.sha_to))}</a>`:esc(sha(dr.sha_from)+' → '+sha(dr.sha_to))}, checked ${ago(dr.ts)} · <a href="/giga-dev-regressions.json${esc(location.search||'')}" target=_blank>raw data</a></div></div>`+
  `<div id=dev-newfail></div>`+devList('Newly broken',dr.newly_failing,'bad')+
  (L(dr.continuity_worse)?`<div class=h id=dev-cont><h2>User tasks that got worse under load</h2><span class=s>${L(dr.continuity_worse)} · each is a user task under one kind of load, before → after this deploy</span></div>`+
   tbl(['User task and load','Before → after','Why'],dr.continuity_worse.map(x=>`<tr><td>${dotc('warn')} ${cellH(x.cell)}</td><td style="white-space:nowrap">${gradeH(x.prev)} → ${gradeH(x.now)}</td><td class=dim>${(x.reasons||[]).map(r=>`<div style="margin-bottom:4px;word-break:break-word" title="${esc(r)}">${codesH(reasonWords(r))}</div>`).join('')||'—'}</td></tr>`),'',['260px','170px','']):'')+
  devList('Fixed',dr.newly_passing,'ok')+devList('Flaky',dr.flaky,'')+
  (L(dr.drift)?`<div class=h><h2>Timing changed</h2><span class=s>typical time vs its usual value</span></div>`+tbl(['What was timed',{t:'Now',n:1},{t:'Usual',n:1},{t:'Change',n:1}],dr.drift.map(x=>`<tr><td>${esc(skName(x.timing))}${cid(x.timing)}</td><td class=n>${sec(x.p50)}</td><td class="n dim">${sec(x.baseline_p50)}</td><td class="n ${x.pct<0?'t-ok':'t-bad'}">${x.pct<0?Math.abs(x.pct)+'% faster':x.pct+'% slower'}</td></tr>`)):'')+
  devList('Still broken',dr.known,'');}
function devList(t,rows,s){rows=Array.isArray(rows)?rows:[];if(!rows.length)return '';
 return `<div class=h><h2>${t}</h2><span class=s>${rows.length}</span></div>`+tbl(['What the check proves','What happened'],rows.map(x=>`<tr><td>${dotc(s)} ${ckH(x.check)}</td><td class="dim" title="${esc(x.detail)}"><div class=two>${codesH(x.detail||'')}</div></td></tr>`),'',['50%','']);}

// ---------------- findings ----------------
const FST={live:'ok',shipping:'run',testing:'run',fixing:'warn',closed:''};
function renderFindings(){const f=D.findings||{},it=f.items||[],leg=f.status_legend||{};
 if(!it.length){$('findlist').innerHTML=empty('No findings file yet.');$('fd_s').textContent='';return;}
 const order=Object.keys(leg),cnt={};it.forEach(x=>{cnt[x.status]=(cnt[x.status]||0)+1;});
 $('fd_s').textContent=order.filter(k=>cnt[k]).map(k=>`${cnt[k]} ${k}`).join(' · ')+(f.updated?` · updated ${f.updated}`:'');
 $('fd_about').textContent=f.about||'';
 $('fd_leg').innerHTML=order.map(k=>`<span>${badge(humanize(k),FST[k]||'')}${esc(leg[k])}</span>`).join('');
 $('fd_chips').innerHTML=`<button class="chip ${FS?'':'on'}" data-fs="">All ${it.length}</button>`+order.filter(k=>cnt[k]).map(k=>`<button class="chip ${FS===k?'on':''}" data-fs="${esc(k)}">${esc(humanize(k))} ${cnt[k]}</button>`).join('');
 $('findlist').innerHTML=tbl([{t:'Status'},{t:'Problem and what users saw'},{t:'How big'},{t:'Where it stands'},{t:'Pull requests'}],it.filter(x=>!FS||x.status===FS).map(x=>
  `<tr><td>${badge(humanize(x.status),FST[x.status]||'')}</td><td><div style="font-weight:500">${esc(x.title)}</div><div class="dim sm" style="margin-top:2px">${esc(x.users_saw||'')}</div></td><td class=sm>${esc(x.size||'')}</td><td class="sm dim">${esc(x.where||'')}</td><td class=sm>${(x.prs||[]).map(n=>`<a href="https://github.com/kortix-ai/platinum/pull/${n}" target=_blank class=mono>#${n}</a>`).join(' ')||'<span class=dim>—</span>'}</td></tr>`),'',['110px','38%','20%','','120px']);}

// ---------------- changes (wins) ----------------
const stageOf=r=>nextPlain(r.next).replace(/ until .*/,'');
function winSentence(r){const e=r.eval||{},t=prTitle(r.pr,r.title);let s=esc(t);
 if(e.speedup_pct!=null){const sp=+e.speedup_pct;s+=`: ${Math.round(Math.abs(sp))}% ${sp>=0?'less':'more'} waiting on the test machine`;}
 if(e.verdict)s+=` <span class="${verdictTone(e.verdict)?'t-'+verdictTone(e.verdict):'dim'}">(rating: ${esc(verdictName(e.verdict))}${r.confirm?`; repeat: ${esc(verdictName(r.confirm))}`:''})</span>`;
 return s;}
function renderWins(){const wn=D.wins||{},rows=wn.rows||[];
 if(!wn.ts){$('winlist').innerHTML=empty('No changes table yet. It refreshes every hour.');$('wins_s').textContent='';return;}
 const onp=rows.filter(r=>r.on_prod).length;
 $('wins_s').textContent=`${rows.length} tracked · ${onp} in production · updated ${ago(wn.ts)}`;
 const stg={};rows.forEach(r=>{const k=stageOf(r);stg[k]=(stg[k]||0)+1;});
 const vis=rows.filter(r=>!WF||stageOf(r)===WF);
 $('winlist').innerHTML=`<div class=chips><button class="chip ${WF?'':'on'}" data-wf="">All ${rows.length}</button>${Object.entries(stg).sort((a,b)=>b[1]-a[1]).map(([k,n])=>`<button class="chip ${WF===k?'on':''}" data-wf="${esc(k)}">${esc(k)} ${n}</button>`).join('')}</div>`+
  tbl(['Pull request','What changed',{t:'Tests',d:'The automated test suite on the pull request.'},{t:'Progress',d:'Three dots: merged, on staging, in production. Green = done.'},'Next step'],vis.flatMap(r=>{const key='w'+r.pr;
   const ci=r.ci==='green'?`${dotc('ok')} pass`:String(r.ci||'').startsWith('red')?`${dotc('bad')} failing`:`${dotc('')} <span class=dim>${r.ci==='running'?'running':'none'}</span>`;
   const nx=r.next||'',ns=/^BLOCKED|^full-roll gate BLOCKED|^eval said FAIL|^CI /.test(nx)?'t-warn':'';
   return [`<tr class=x data-x="${key}"><td><a href="https://github.com/kortix-ai/platinum/pull/${r.pr}" target=_blank class=mono>#${r.pr}</a></td><td><div class=two title="${esc(r.title)}">${winSentence(r)}</div></td><td style="white-space:nowrap">${ci}</td>`+
    `<td><span class=stages title="merged: ${r.merged?'yes':'no'} · staging: ${r.on_staging?'yes':'no'} · production: ${r.on_prod?'yes':'no'}"><i class="${r.merged?'y':''}"></i><i class="${r.on_staging?'y':''}"></i><i class="${r.on_prod?'y':''}"></i></span></td><td class="${ns}" title="${esc(nx)}"><div class=two>${codesH(nextPlain(nx))}</div></td></tr>`,
    `<tr class="more ${EXP.has(key)?'on':''}" data-m="${key}"><td colspan=5>Pull request title: ${codesH(r.title)}<br>Next step, in full: ${codesH(nx)}${/BLOCKED/.test(nx)?`<br>${nx.split(':').slice(1).join(':').split(' — ')[0].split(';').map(w=>esc(gateReason(w.trim()))).join('<br>')}`:''}<br><span class=dim>part: ${esc({agent:'host software',cp:'control plane',guest:'inside the sandbox',other:'other'}[r.kind]||r.kind||'—')} · on hosts: ${esc(Object.entries(r.live||{}).map(([k,x])=>(k==='agent_hosts'?'hosts with it ':k==='cp'?'control plane has it ':k+' ')+x).join(' · ')||'—')}</span>${r.note?`<br><span class=dim>${codesH(r.note)}</span>`:''}</td></tr>`];}),'',['104px','42%','90px','150px','']);}

// ---------------- checks (eval) ----------------
function renderGiga(){const g=D.giga||{},gt=g.targets||{},ts=Object.keys(gt).sort();
 if(!ts.length){$('giga').innerHTML=empty('No check results yet. The test machine runs every check every 6 h.');$('giga_s').textContent='';['giga_fail','giga_cat','giga_sk'].forEach(i=>{$(i).innerHTML='';});['gf_n','gc_n','gs_n'].forEach(i=>{$(i).textContent='';});return;}
 const tot=ts.reduce((a,t)=>a+gt[t].fail+gt[t].error,0);
 $('giga_s').textContent=`${tot} failures/errors · ${ts.reduce((n,t)=>n+(Number.isFinite(gt[t].skip)?gt[t].skip:0),0)} skipped · ${ts.length} recorded targets`;
 const fails=ts.flatMap(t=>(gt[t].failed||[]).map(f=>[t,f]));
 const cats={};ts.forEach(t=>Object.values(gt[t].checks||{}).forEach(c=>{cats[c.category]=1;}));
 const cell=(t,cat)=>{const cs=Object.values(gt[t].checks||{}).filter(c=>c.category===cat);if(!cs.length)return '<td class="n dim">—</td>';
  const p=cs.filter(c=>c.status==='pass').length,f=cs.filter(c=>c.status==='fail'||c.status==='error').length;return `<td class="n ${f?'t-bad':''}">${p} of ${cs.length}</td>`;};
 const kinds={};ts.forEach(t=>Object.keys(gt[t].start_kinds||{}).forEach(k=>{kinds[k]=1;}));
 const skT=ts.filter(t=>Object.keys(gt[t].start_kinds||{}).length);
 $('giga').innerHTML=giTargets(ts,gt);
 $('gf_n').textContent=fails.length?String(fails.length):'none';
 $('giga_fail').innerHTML=fails.length?`<table class=fixed><colgroup><col style="width:150px"><col style="width:42%"><col></colgroup><thead><tr><th>Where</th><th>What the check proves</th><th>What went wrong</th></tr></thead><tbody>${fails.flatMap(([t,f],i)=>[`<tr class=x data-x="gf${i}"><td>${dotc('bad')} ${esc(tgtName(t))}</td><td title="${esc(ckText(f.check))}"><div class=two>${ckH(f.check)}</div></td><td class=dim><div class=two>${codesH(f.detail)}</div></td></tr>`,`<tr class="more ${EXP.has('gf'+i)?'on':''}" data-m="gf${i}"><td colspan=3><div style="color:var(--fg);margin-bottom:6px">${esc(ckText(f.check))}</div><span class=mono>${codesH(f.detail)}</span></td></tr>`]).join('')}</tbody></table>`:'<div class=empty>No failed check records in these scheduled receipts. Skipped or missing checks are not passes.</div>';
 $('gc_n').textContent=`${Object.keys(cats).length} areas, passed of total`;
 $('giga_cat').innerHTML=`<table><thead><tr><th>Area</th>${ts.map(t=>`<th class=n>${esc(tgtName(t))}</th>`).join('')}</tr></thead><tbody>${Object.keys(cats).sort().map(cat=>`<tr><td>${esc(humanize(cat))}</td>${ts.map(t=>cell(t,cat)).join('')}</tr>`).join('')}</tbody></table>`;
 $('gs_n').textContent=skT.length?`time until the first command runs, ${Object.keys(kinds).length} kinds of start`:'none';
 $('giga_sk').innerHTML=skT.length?`<table><thead><tr><th>Kind of start</th>${skT.map(t=>`<th class=n title="half of the starts were faster">${esc(tgtName(t))}, typical</th><th class=n title="1 in 10 starts took longer">slow end</th>`).join('')}</tr></thead><tbody>${Object.keys(kinds).sort().map(k=>`<tr><td>${esc(skName(k))}${cid(k)}</td>${skT.map(t=>{const v=(gt[t].start_kinds||{})[k];return v?`<td class=n>${sec(v.p50)}</td><td class="n dim">${sec(v.p90)}</td>`:'<td class="n dim">—</td><td class="n dim">—</td>';}).join('')}</tr>`).join('')}</tbody></table>`:'';}
function lbSentence(e,lb){let s=codesH(candName(e));const sp=e.speedup_pct;
 if(Number.isFinite(sp))s+=`: ${Math.round(Math.abs(sp))}% ${sp>=0?'less':'more'} waiting`;
 const v=(e.confirm_of?'repeat run: ':'')+verdictName(e.verdict)+(e.status?`, ${verdictName(e.status)}`:'');
 const tone=(e.status&&verdictTone(e.status)==='bad')?'bad':verdictTone(e.verdict);
 s+=` <span class="${tone?'t-'+tone:'dim'}">(rating: ${esc(v)})</span>`;
 if((e.gates||[]).length)s+=` <span class=t-bad>· blocked by ${e.gates.length} problem${e.gates.length>1?'s':''}</span>`;
 else if((e.invalid||[]).length)s+=` <span class=t-warn>· test machine changed mid-test</span>`;
 if(e.exam&&e.exam!==lb.exam)s+=` <span class=dim>· older scoring rules</span>`;
 return s;}
function renderMetaEval(){
 const e=D.meta_eval||{},pairs=e.ordered_pairs,controls=e.controls;
 if(e.version!==1||!Number.isSafeInteger(pairs)||pairs<=0||!controls||Array.isArray(controls)||typeof controls!=='object'||!Object.keys(controls).length){
  $('meta_eval_s').textContent='unavailable';
  $('meta_eval').innerHTML=empty('No complete evaluator self-check receipt. This does not establish fresh live A/A calibration.');
  return;
 }
 const count=x=>Number.isSafeInteger(x)&&x>=0?x:'unavailable';
 const when=t=>Number.isFinite(t)&&t>0?new Date(t*1000).toISOString().replace('T',' ').replace('.000Z',' UTC'):'time unavailable';
 const labels={
  'no-op same-binary historical pairs':'Unchanged historical host/client measurements',
  broken:'Simulated missing resume verification',
  flaky:'Simulated failed create verification',
  crash:'Simulated failed scenario',
  'proportional-2x-faster':'Host + client times divided by 2 (simulated)',
  'proportional-1.5x-slower':'Host + client times multiplied by 1.5 (simulated)',
  'host-only-2x-claim':'Only host times divided by 2 (simulated claim)'
 };
 const outcomes=['WIN','NEUTRAL','FAIL','INVALID'];
 const rows=Object.entries(controls).map(([name,hist])=>{
  const valid=hist&&typeof hist==='object'&&!Array.isArray(hist)&&Object.values(hist).every(x=>Number.isSafeInteger(x)&&x>=0)&&Object.values(hist).reduce((a,b)=>a+b,0)===pairs;
  if(!valid)return `<tr><td>${esc(labels[name]||name)}</td><td colspan=5 class=t-warn>Incomplete or malformed outcome counts; unavailable</td></tr>`;
  const other=Object.entries(hist).filter(([key])=>!outcomes.includes(key)).reduce((sum,[,n])=>sum+n,0);
  return `<tr><td>${esc(labels[name]||name)}</td>${outcomes.map(v=>`<td class=n>${hist[v]||0}</td>`).join('')}<td class=n>${other}</td></tr>`;
 });
 const dep=e.deployment||{},guard=dep.guard_result==='PASS'
  ?`${count(dep.semantic_regressions)} semantic regressions and ${count(dep.synthetic_scorer_cases)} synthetic scorer cases passed on the recorded Linux source.`
  :'Recorded Linux guard outcome unavailable.';
 $('meta_eval_s').textContent=`${e.exam||'exam unavailable'} · receipt ${when(e.recorded_at)}`;
 const malformed=Object.values(controls).filter(hist=>!hist||typeof hist!=='object'||Array.isArray(hist)||!Object.values(hist).every(x=>Number.isSafeInteger(x)&&x>=0)||Object.values(hist).reduce((a,b)=>a+b,0)!==pairs).length;
 $('meta_eval').innerHTML=`<div class="card evidence-status"><div>${badge('Historical replay receipt','')} ${badge('Live A/A calibration not established','warn')}<p>${count(e.complete_runs)} complete source runs · ${pairs} ordered pairs · ${Object.keys(controls).length} perturbations${malformed?` · <span class=t-warn>${malformed} incomplete control outcomes</span>`:''}.</p><p>Pairs reuse observations; they are not independent trials. Replay sensitivity is not a live power estimate or a false-positive probability.</p></div></div>`+
  `<details id=evaluator-controls><summary>Control outcomes · unchanged measurements, broken evidence and simulated speed changes</summary><div class=tech-body>`+
  tbl(['Perturbation',...outcomes.map(v=>[v]),['Other/error']],rows)+
  `<p class="sm muted">NEUTRAL on a simulated improvement means no win was certified. No scoring thresholds were tuned to this replay. ${count(e.suite_records)} ledger records; newest complete source run: ${when(e.newest_complete_source_run_at)}.</p></div></details>`+
  `<details id=evaluator-identity><summary>Receipt identity, deployment guard and technical logs</summary><div class=tech-body><p class="sm muted">Recorded canonical deployment: ${esc(dep.exam||'unavailable')} at ${when(dep.at)}. ${esc(guard)} Historical ledgers ${dep.history_unchanged===true?'were byte-preserved during cutover':'have no preservation proof in this receipt'}. This receipt does not attest that runtime source has remained unchanged since then.</p><pre>${esc(JSON.stringify({source_main_sha:e.source_main_sha,ledger_sha256:e.ledger_sha256,source_hashes:e.source_hashes,guard_source_hashes:dep.source_hashes,guard_logs:dep.checks,fresh_live_AA:e.fresh_live_AA,scope:e.scope},null,2))}</pre></div></details>`;
}
function renderLb(){const lb=D.leaderboard||{},le=lb.entries||[],W=(lb.weights||{}).default||{},scen=Object.keys(W),nw=lb.now||{};
 const G=lb.gates||{},pw=lb.power||{};
 $('t_score').setAttribute('title',(LBL.terms||{})['user-weighted speed score']||'');
 $('lbhow').innerHTML=`<b>What is timed.</b> The waits users actually have: ${scen.map(s=>`${esc(lc(suiteName(s)))} (${Math.round(100*W[s])}% of production's waiting)`).join(', ')}. Each is weighted by how much of production users' waiting it causes.<br><br>`+
  `<b>How.</b> The candidate and production's version take turns on the test machine (A, B, B, A, …), each round with a fresh template, so slow periods hit both. The result is the typical difference, with a 95% range.<br><br>`+
  `<b>Recorded gates.</b> Every sandbox must work. Per-wait regression tolerance: ${Number.isFinite(G.regression_tol)?Math.round(100*G.regression_tol)+'%':'unavailable'}. Required score improvement: ${Number.isFinite(G.win_score)?Math.round(100*(1-G.win_score))+'%':'unavailable'}, with the whole recorded interval faster; a gate failure still blocks a win. `+
  (pw.certifies_pct_by_pairs?`Recorded protocol sensitivity annotations: 2 rounds ${esc(pw.certifies_pct_by_pairs[2]??'unavailable')}%; 4 rounds ${esc(pw.certifies_pct_by_pairs[4]??'unavailable')}%. These are not fresh live calibration.`:'No sensitivity annotation is recorded.')+
  `<br><br><span class=dim>Rule identity: ${esc(lb.exam||'unavailable')}. To rate a branch: <code>pae submit &lt;git-ref&gt;</code>. This protocol is separate from the native benchmark score.</span>`;
 $('lb_s').textContent=(nw.state==='rating'?`rating ${candName(nw)} · estimated finish ${hm(nw.eta)}`:nw.state?`recorded state: ${nw.state}`:'scheduler status unavailable')+` · ${Array.isArray(lb.plan)?lb.plan.length+' queued':'queue unavailable'}`;
 if(!le.length){$('lb').innerHTML=empty('No recorded paired ratings available. No candidate outcome or speed claim can be established from an empty source.');return;}
 const latest=le.reduce((newest,e)=>Number.isFinite(e.ts)&&(!Number.isFinite(newest.ts)||e.ts>newest.ts)?e:newest,le[0]);
 $('lb').innerHTML=`<div class="card pad"><div class="sm muted">${Number.isFinite(latest.ts)?'Newest timestamped rating · '+esc(new Date(latest.ts*1000).toLocaleString()):'Recorded rating · time and ordering unavailable'}</div><p style="margin:8px 0">${lbSentence(latest,lb)}</p><div class="sm muted">This is a recorded paired comparison, not a live calibration or a native-bank score. Open a rating for its scenarios, intervals and blocking gates.</div></div><details id=paired-ratings><summary>All ${le.length} recorded candidate ratings and per-scenario evidence</summary><div class=tech-body>`+tbl(['#','What was rated',{t:'Recorded 95% interval',d:'Interval reported by this rating receipt; validity and gates are shown in its details.',n:1},{t:'Estimated user-hours saved / day',d:"Recorded projection of production waiting saved per day if shipped, not measured production savings.",n:1},{t:'Recorded',n:1}],le.flatMap((e,i)=>{const key='lb'+i,ps=e.per_scenario||{};
  return [`<tr class=x data-x="${key}"><td class="dim">${i+1}</td><td><div class=two>${lbSentence(e,lb)}${e.pr?` <a class="dim mono" href="https://github.com/kortix-ai/platinum/pull/${e.pr}" target=_blank>#${e.pr}</a>`:''}</div></td>`+
   `<td class="n dim" style="white-space:nowrap">${e.ci_pct?`${e.ci_pct[0].toFixed(0)}% to ${e.ci_pct[1].toFixed(0)}%`:'—'}</td><td class=n>${e.wait_s_saved_per_day!=null?(e.wait_s_saved_per_day/3600).toFixed(1):'—'}</td><td class="n dim" style="white-space:nowrap">${e.ts?new Date(e.ts*1000).toLocaleDateString([], {month:'short',day:'numeric'})+' '+hm(e.ts):'—'}</td></tr>`,
   `<tr class="more ${EXP.has(key)?'on':''}" data-m="${key}"><td colspan=5>${scen.length?`<table style="margin-bottom:8px"><thead><tr><th>Wait</th><th class=n>Less waiting</th><th class=n>Production's version</th><th class=n>This change</th><th class=n>Range</th><th class=n>Samples</th></tr></thead><tbody>${scen.map(s=>{const x=ps[s];return x?`<tr><td>${esc(suiteName(s))} <span class=dim>${Math.round(100*W[s])}%</span></td><td class=n>${pct(100*(1-x.ratio))}</td><td class=n>${sec(x.base_p50)}</td><td class=n>${sec(x.cand_p50)}</td><td class="n dim">${x.ci?`${(100*(1-x.ci[1])).toFixed(0)}% to ${(100*(1-x.ci[0])).toFixed(0)}%${x.aa?'':' (wide: no history yet)'}`:'—'}</td><td class="n dim">${(x.n||[]).join(' + ')}</td></tr>`:'';}).join('')}</tbody></table>`:''}`+
    `<span class=dim>Internal id ${esc(e.id)}${e.producer?` · made by ${codesH(e.producer)}`:''} · ${e.blocks||'?'} rounds, ${e.duration_min||'?'} min</span>${e.note?`<br>${codesH(e.note)}`:''}${(e.gates||[]).length?`<br><span class=t-bad>${e.gates.map(codesH).join('<br>')}</span>`:''}${e.rescored?`<br>rescored: ${esc(e.rescored.why)}`:''}</td></tr>`];}),'',['44px','','150px','120px','130px'])+`</div></details>`;}

// ---------------- test machine (twin) ----------------
function renderSuite(){const su=(D.suite||{}).latest,sh=(D.suite||{}).history||[];
 if(!su){$('suite').innerHTML=empty('No timing run yet. It runs every 3 h.');$('suite_s').textContent='';return;}
 const fp=su.fingerprint||{},inv=su.invalid||[],spf=su.preflight||{};
 $('suite_s').textContent=`last run ${ago(su.ts)} · ${sh.length} runs kept`;
 $('suite').innerHTML=(inv.length?`<div class="card list" style="margin-bottom:12px"><div>${dotc('warn')}<span>The test machine itself changed, so this run cannot blame the code: ${esc(inv.join('; '))}</span></div></div>`:'')+
  tbl(['What is timed',{t:'Succeeded',n:1},{t:'Typical',d:'Half of the attempts were faster.',n:1},{t:'Slow end',d:'1 in 10 took longer than this.',n:1},{t:'Worst',n:1},{t:'Change vs the last 5 runs',d:'Flagged when it moves more than its own normal run-to-run noise.'},'Recent runs'],Object.entries(su.scenarios||{}).flatMap(([n,x],i)=>{if(x.error)return [`<tr><td>${esc(suiteName(n))}</td><td colspan=6 class=t-bad>${esc(x.error)}</td></tr>`];
   const t=(x.phases||{}).total||{},rg=(su.regressions||{})[n],tr=sh.filter(h=>(h.p50||{})[n]!=null&&!(h.invalid||[]).length).slice(-16).map(h=>h.p50[n]);
   const d=rg?(100*rg.delta).toFixed(1):null;
   const vs=rg?(rg.suppressed?badge(`${d>0?'+':''}${d}%, not trusted`,'warn'):rg.flag?badge(`${d}% slower`,'bad'):`<span class=dim>${d>0?'+':''}${d}%, normal</span>`):'<span class=dim>collecting history</span>';
   const ph=x.phases||{},cs=(su.cusum||{})[n],key='su'+i;
   return [`<tr class=x data-x="${key}"><td>${esc(suiteName(n))}${cid(n)}</td><td class=n>${x.verified} of ${x.n}</td><td class=n>${sec(t.p50)}</td><td class="n dim">${sec(t.p90)}</td><td class="n dim">${sec(t.max)}</td><td>${vs}${cs&&cs.alarm?' '+badge('slow drift','bad'):''}</td><td>${spark(tr,120,20)}</td></tr>`,
    `<tr class="more ${EXP.has(key)?'on':''}" data-m="${key}"><td colspan=7>Steps: assembling the template ${sec((ph.materialize||{}).p90)} (slow end) · copying the disk ${sec((ph.cloneRootfs||{}).p50)} · booting ${sec((ph.waitGuestReady||{}).p50)}`+
     (rg&&!rg.suppressed?` · now ${sec(rg.now_p50)} vs ${sec(rg.baseline_p50)} before; flagged above ${rg.gate!=null?(100*rg.gate).toFixed(0)+'%':'15%'}`:rg&&rg.suppressed?` · ${esc(rg.suppressed)}`:'')+
     (cs?`<br>Slow-drift detector: ${cs.alarm?'alarm':'quiet'} (${cs.s_plus} of ${cs.h})${cs.improved?', steadily faster':''}`:'')+`</td></tr>`];}))+
  `<div class="sm dim" style="margin-top:8px">Machine: host software ${esc(fp.agent_md5||'?')}, kernel ${esc(fp.kernel||'?')}, disk scheduler ${esc(fp.scheduler||'?')}, storage reply ${(spf.probe||{}).s3_ms??'?'} ms${(spf.healed||[]).length?'; repaired before the run: '+spf.healed.map(esc).join(', '):''}. ${sh.filter(h=>(h.invalid||[]).length).length} past runs were not trusted because the machine had changed.</div>`;}
function renderSut(){const cp=D.cp||[],cur=cp[cp.length-1]||{g:{}},g=cur.g||{};const lats=cp.map(x=>x.lat).filter(x=>x!=null).sort((a,b)=>a-b);
 if(!cp.length){$('sut').innerHTML=empty('No control-plane snapshots available. Status is unknown, not down.');return;}
 $('sut').innerHTML=`<div class=stats>`+stat('Control plane',cur.ok?'up':'down','answers its health check',cur.ok?'t-ok':'t-bad')+
  stat('Hosts healthy',g.aec_hosts_total!=null?`${g.aec_hosts_healthy.toFixed(0)} of ${g.aec_hosts_total.toFixed(0)}`:'—','reporting and accepting work')+
  stat('Sandboxes',g.aec_sandboxes!=null?g.aec_sandboxes.toFixed(0):'—','on the test machine now')+
  stat('Host memory in use',g.aec_host_mem_used_pct!=null?g.aec_host_mem_used_pct.toFixed(1)+'%':'—','busiest host; over 85% slows sandboxes')+
  stat('Health check reply',lats.length?lats[Math.floor(lats.length/2)].toFixed(0)+' ms':'—','typical, last 6 min')+
  `<div class=stat style="flex:1;min-width:200px;max-width:none"><div class=l>Health check reply, last 6 min</div>${spark(cp.map(x=>x.lat),360,32,'#fafafa')}</div></div>`;}
function renderFid(){const tw=D.twin||{},rows=tw.rows||[];
 if(!rows.length){$('fidelity').innerHTML=empty('Not fitted yet. It needs timings at several machine sizes first.');return;}
 const ks=[...new Set(rows.map(r=>r.k))].sort((a,b)=>a-b),ph=[...new Set(rows.map(r=>r.phase))];
 $('fidelity').innerHTML=tbl(['Step'].concat(ks.map(k=>[k===1?'1 at a time':k+' at once']),[{t:'Matches production?',d:'Only where production has a measurement of the same thing.'}]),ph.flatMap((p,i)=>{const rs=rows.filter(r=>r.phase===p),gd=rs.filter(r=>r.fidelity!=null),bad=gd.filter(r=>!r.fidelity).length;
   const v=gd.length?badge(bad?`no, ${bad} of ${gd.length} differ`:`yes, ${gd.length} of ${gd.length}`,bad?'bad':'ok'):'<span class=dim>production has no comparable number</span>';
   return [`<tr class=x data-x="tw${i}"><td>${esc(phaseName(p))}${cid(p)}</td>${ks.map(k=>{const r=rs.find(x=>x.k===k);return `<td class="n ${r&&r.fidelity===false?'t-bad':''}">${r?sec(r.pred):'—'}</td>`;}).join('')}<td>${v}</td></tr>`,
    `<tr class="more ${EXP.has('tw'+i)?'on':''}" data-m="tw${i}"><td colspan=${ks.length+2}>${rs.map(r=>`${r.k} at once: predicted ${sec(r.pred)} (95% range ${sec(r.ci[0])} to ${sec(r.ci[1])})${r.prod!=null?`, production ${sec(r.prod)}, ${r.fidelity?'matches':'differs'}`:', no production number'}`).join('<br>')}</td></tr>`];}))+
  `<div class="sm dim" style="margin-top:8px" title="${esc(tw.note||'')}">Predicted times for production's 48 cores. Select a row for the ranges and production's numbers.</div>`+
  (D.fidelity?`<div class=note style="padding:8px 0 0">About the test machine: ${codesH(D.fidelity)}</div>`:'');}
function gstate(s){const o=s.outcomes||{},c=[];const fs=(o['failed-start']||0)+(o['timeout']||0);if(fs)c.push(`${fs} failed to start`);if(o.rejected)c.push(`${o.rejected} refused`);if(o.unverified)c.push(`${o.unverified} not verified`);if((s.leaks||[]).length)c.push(`${s.leaks.length} left behind`);if(!s.cp_ok)c.push('control plane down');
 return c.length?badge(c.join(' · '),'bad'):'<span class=dim>none</span>';}
function renderRuns(){const runs=D.runs||[],recs=D.last_records||[],kn=D.knee||{};
 $('runs_s').textContent=runs.length?`${runs.length} kept`:'';
 $('runs').innerHTML=runs.length?tbl(['When','Run',{t:'Sandboxes at once',n:1},{t:'Worked',n:1},{t:'Typical ready',d:'Half were ready sooner.',n:1},{t:'Slow end',d:'1 in 20 took longer.',n:1},'Problems'],runs.slice().reverse().slice(0,14).flatMap((s,i)=>[`<tr class=x data-x="rn${i}"><td class=dim>${new Date(s.ts*1000).toLocaleTimeString()}</td><td class=mono>${esc(s.label)}</td><td class=n>${s.concurrency}</td><td class=n>${s.verified} of ${s.n}</td><td class=n>${sec(s.ready_p50)}</td><td class=n>${sec(s.ready_p95)}</td><td>${gstate(s)}</td></tr>`,`<tr class="more ${EXP.has('rn'+i)?'on':''}" data-m="rn${i}"><td colspan=7>server side ${sec(s.srv_p95)} · first command ${sec(s.exec_p95)} · ${(s.throughput_per_s||0).toFixed(2)} tasks per second · €${s.cost_per_ktask!=null?s.cost_per_ktask.toFixed(3):'—'} per 1,000 tasks (slow end)</td></tr>`])):empty('No test runs kept yet. They appear here as soon as the test machine serves its first sandbox.');
 $('cdf').innerHTML=cdf([{vals:recs.filter(r=>r.ready_ms!=null).map(r=>r.ready_ms),color:'#c58b58'},{vals:recs.filter(r=>r.srv_ms!=null).map(r=>r.srv_ms),color:'#a1a1aa'}],640,200);
 $('cdfleg').textContent=recs.length?'Orange: observed client wait. Gray: observed server time only. Vertical axis: cumulative share; horizontal axis: milliseconds.':'';
 $('knee').innerHTML=kneeChart(kn.rows,kn.knee,640,200);
 $('kneetxt').textContent=kn.rows&&kn.rows.length?`Orange: observed slow-end time to ready (left axis, ms). Gray dashed: observed share that worked (right axis), not qualified passes. Limit: ${kn.knee??'not reached'}${kn.done?'':' (still rising)'}.`:'';}
function renderOpt(){const o=D.opt||{},c=o.counts||{},b=o.bandit||{},r=o.race,ct=o.control||{};
 const vs=ct.best_vs_prod,cv=ct.cv_cost,live=o.mode==='live';
 const vsT=vs==null?(live?'measuring':'not applicable'):(cv!=null&&Math.abs(vs)<=2*cv)?'within noise':`<span class="${vs<0?'t-ok':'t-bad'}">${vs<0?Math.abs(100*vs).toFixed(1)+'% cheaper':(100*vs).toFixed(1)+'% dearer'}</span>`;
 const names=Object.keys(b),mx=Math.max(1,...names.map(n=>b[n].pulls));
 $('opt').innerHTML=`<div class=stats>`+stat('Mode',live?'real machine':'simulation','')+stat('Tried',c.done??'—','settings tried')+stat('Stopped early',c.pruned??'—','clearly worse, cut short')+stat('Workable',o.feasible_pct!=null?o.feasible_pct.toFixed(0)+'%':'—','settings that met every limit')+stat('Best vs production settings',vsT,'cost per task')+stat('Noise',cv!=null?(100*cv).toFixed(1)+'%':'—','run-to-run variation; smaller gains are not real')+`</div>`+
  (names.length?`<table><thead><tr><th>Search method</th><th class=n>Tries</th><th class=n>Best results</th><th>Share of tries</th></tr></thead><tbody>${names.map(n=>`<tr><td>${esc(n)}</td><td class=n>${b[n].pulls}</td><td class=n>${b[n].wins}</td><td><div style="height:4px;background:var(--line);max-width:240px"><div style="height:4px;width:${(100*b[n].pulls/mx).toFixed(0)}%;background:#c58b58"></div></div></td></tr>`).join('')}</tbody></table>`:'')+
  ((o.convergence||[]).length>1?`<div class=pad><div class="sm dim">Best result so far, by try</div>${spark(o.convergence,640,60,'#fafafa')}</div>`:'');}
function renderProps(){const pr=D.proposals||[];
 $('props').innerHTML=pr.length?`<table><thead><tr><th>When</th><th>Idea</th><th>Files changed</th><th>Checks before testing</th><th>Result</th></tr></thead><tbody>${pr.slice().reverse().map(p=>`<tr><td class=dim>${p.ts?new Date(p.ts*1000).toLocaleTimeString():'—'}</td><td>${codesH(p.hypothesis)} <span class=dim>${codesH(p.title||'')}</span></td><td class="mono dim">${esc((p.diff_stat||[]).join(' '))}</td><td>${Object.entries(p.gates||{}).map(([k,v])=>`<span title="${esc(v)}" style="margin-right:8px">${dotc(v==='ok'?'ok':'bad')} <span class=sm>${esc(humanize(k))}</span></span>`).join('')}</td><td>${badge(p.verdict==='READY_FOR_BENCH'?'ready to time':humanize(String(p.verdict||'').toLowerCase()),p.verdict==='READY_FOR_BENCH'?'ok':'')}</td></tr>`).join('')}</tbody></table>`:'<div class=empty>No AI-proposed changes yet.</div>';}
function renderExps(){const ex=(D.experiments||{}).experiments||[];
 $('exps').innerHTML=ex.length?ex.map(e=>`<div class=pad style="border-bottom:1px solid var(--line)"><div style="display:flex;gap:8px;align-items:center"><b>${codesH(e.title)}</b>${cid(e.id)} ${badge(/ACCEPT/i.test(e.verdict||'')?'kept':String(e.verdict||'').split(':')[0].toLowerCase(),/ACCEPT/i.test(e.verdict||'')?'ok':'')}</div><div class="sm dim" style="margin:4px 0 8px">${codesH(e.hypothesis||'')}</div>`+
  `<table><thead><tr><th>Measured</th><th class=n>Before</th><th class=n>After</th><th class=n>Change (typical)</th><th class=n>95% range</th></tr></thead><tbody>${(e.rows||[]).map(r=>`<tr><td>${codesH(r.metric)}</td><td class=n>${esc(r.a)}</td><td class=n>${esc(r.b)}</td><td class="n ${r.delta_pct<0?'t-ok':'t-bad'}">${r.delta_pct==null?'—':(r.delta_pct>0?'+':'')+r.delta_pct+'%'}</td><td class="n dim">${esc(r.ci)}</td></tr>`).join('')}</tbody></table>${e.conclusion?`<div class="sm dim" style="margin-top:8px">${codesH(e.conclusion)}</div>`:''}</div>`).join(''):'<div class=empty>No A/B experiments yet.</div>';}

// ---------------- shell ----------------
const TABS=['overview','tests','e2e','eval','operations','findings','wins','twin'];
const OPS=['operations','findings','wins','twin'];
function show(t){const changed=TAB!==(t||'overview');TAB=t||'overview';TABS.forEach(x=>{const s=$('tab-'+x);if(s)s.classList.toggle('on',x===TAB);});
 document.querySelectorAll('#nav a[data-t]').forEach(a=>{const active=a.getAttribute('data-t')===TAB;a.classList.toggle('on',active);if(active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
 const menu=$('operations-nav');if(menu){const summary=menu.querySelector('summary'),active=OPS.includes(TAB);summary.classList.toggle('on',active);if(active)summary.setAttribute('aria-current','page');else summary.removeAttribute('aria-current');if(changed)menu.open=false;}}
// Preserve legacy #overview:<card> links after moving telemetry to Operations.
function hashState(){let h='';try{h=String(location.hash||'').replace('#','');}catch(e){}const [t,o]=h.split(':');return {tab:t==='overview'&&o?'operations':TABS.includes(t)?t:'overview',open:o||null};}
function detailState(){const state=new Map();document.querySelectorAll('main details[id]').forEach(el=>state.set(el.id,el.open));const active=document.activeElement;if(active&&active.matches&&active.matches('summary')){const details=active.parentNode;if(details&&details.id){state.focusId=details.id;state.focusNode=active;}}return state;}
function restoreDetails(state){state.forEach((open,id)=>{const el=$(id);if(el)el.open=open;});if(state.focusId&&state.focusNode.isConnected===false){const summary=$(state.focusId)?.querySelector('summary');if(summary)summary.focus({preventScroll:true});}}
function enhanceRows(){document.querySelectorAll('tr[data-x]').forEach(row=>{row.tabIndex=0;row.setAttribute('role','button');row.setAttribute('aria-expanded',String(EXP.has(row.getAttribute('data-x'))));row.setAttribute('aria-label','Show or hide details: '+row.textContent.trim());});}
function render(){const opened=detailState(),focused=document.activeElement,key=focused&&focused.getAttribute&&focused.getAttribute('data-x');
 $('env').textContent='Benchmark evidence';
 const tc=$('t_canary');if(tc)tc.setAttribute('title',(LBL.terms||{}).canary||'');
 const ll=$('ll');if(ll&&location.search)ll.setAttribute('href','/loadlab'+location.search);
 renderOperations(); renderFindings(); renderWins(); renderGiga(); renderMetaEval(); renderLb(); renderSuite(); renderSut(); renderFid(); renderRuns(); renderOpt(); renderProps(); renderExps();
 restoreDetails(opened);enhanceRows();if(key){const row=Array.from(document.querySelectorAll('tr[data-x]')).find(el=>el.getAttribute('data-x')===key);if(row)row.focus({preventScroll:true});}}
document.addEventListener('click',ev=>{let el=ev.target;for(let i=0;el&&i<6;i++,el=el.parentNode){if(!el.getAttribute)continue;
  const go=el.getAttribute('data-go');if(go){ev.preventDefault&&ev.preventDefault();goTo(go);return;}
  const d=el.getAttribute('data-d');if(d){OPEN=OPEN===d?null:d;try{history.replaceState(null,'','#operations'+(OPEN?':'+OPEN:''));}catch(e){}show('operations');renderOperations();enhanceRows();return;}
  const wf=el.getAttribute('data-wf');if(wf!==null){WF=wf||null;renderWins();return;}
  const fs=el.getAttribute('data-fs');if(fs!==null){FS=fs||null;renderFindings();return;}
  const x=el.getAttribute('data-x');if(x&&!(ev.target.closest&&ev.target.closest('a,button,summary,input,select,textarea'))){if(EXP.has(x))EXP.delete(x);else EXP.add(x);const m=document.querySelector(`tr[data-m="${x}"]`);if(m)m.classList.toggle('on',EXP.has(x));el.setAttribute('aria-expanded',String(EXP.has(x)));return;}}});
document.addEventListener('keydown',ev=>{if((ev.key==='Enter'||ev.key===' ')&&ev.target.matches&&ev.target.matches('tr[data-x]')){ev.preventDefault();ev.target.click();}});
document.addEventListener('keydown',ev=>{if(ev.key==='Escape'&&$('operations-nav').open){$('operations-nav').open=false;$('operations-nav').querySelector('summary')?.focus();}});
$('nav').addEventListener('click',event=>{if(event.target.closest('a'))$('operations-nav').open=false;});
window.onhashchange=()=>{const h=hashState();OPEN=h.open;show(h.tab);renderOperations();enhanceRows();};
OPEN=hashState().open;
let inventoryRequest=0;
async function loadInventory(){
 const request=++inventoryRequest,requestedSearch=location.search;
 const current=()=>request===inventoryRequest&&location.search===requestedSearch;
 const inventory=$('inventory'),campaign=$('campaign'),measurements=$('measurements');
 const benchmark=(data,options={})=>[['benchmark-overview','overview'],['benchmark-tests','tests'],['benchmark-e2e','e2e'],['benchmark-metrics','metrics']].forEach(([id,view])=>BenchEvidence.mountBenchmark($(id),data,{...options,view}));
 let benchmarkLoaded=false,opened=null,benchmarkOptions={};
 try{
  const sourceResponse=await fetch('/loadlab/api/sources',{cache:'no-store'});
  if(!sourceResponse.ok)throw new Error('Evidence sources unavailable');
  const sources=await sourceResponse.json();
  if(!current())return;
  const requested=new URLSearchParams(requestedSearch).get('source')||sources.default;
  const source=(sources.sources||[]).find(s=>s.id===requested);
  if(!source)throw new Error('No evidence source');
  benchmarkOptions={sourceId:source.id,sourceLabel:source.label||source.id,operationName:id=>(LBL.ops||{})[id]||humanize(id)};
  const response=await fetch('/loadlab/api/source/'+encodeURIComponent(source.id)+'/catalog',{cache:'no-store'});
  if(!response.ok)throw new Error('Benchmark inventory unavailable');
  const catalog=await response.json(),inv=catalog.inventory;
  if(!current())return;
  benchmarkOptions.checks=Array.isArray(inv?.checks)?inv.checks:catalog.checks;
  BenchShell.update(source,catalog.benchmark,catalog.read_only,catalog);
  opened=detailState();
  benchmark(catalog.benchmark,benchmarkOptions);
  benchmarkLoaded=true;
  if(!inv||!Array.isArray(inv.checks)||!Number.isInteger(inv.registered_checks))inventory.textContent='Full technical registry inventory unavailable; missing definitions are not zero.';
  else{
  const open=!!document.getElementById('registered-checks')?.open,scenarioOpen=!!document.getElementById('scenario-matrix')?.open;
  inventory.innerHTML=`<div class=h style="margin-top:0"><h2>Complete technical registry</h2><a class=s href="#tests">Back to native test evidence →</a></div><div class=stats>`+
   stat('Registered benchmark checks',inv.registered_checks,'Unique definitions in the full Giga registry; not a passing-test count')+
   stat('User workflows',(catalog.workflows||[]).length,'Available journey definitions; not all workload combinations have run')+
   stat('Load generators',(catalog.generators||[]).length,'Available load conditions, including mixed traffic')+`</div>`+
   `<div class="sm dim">${Number.isInteger(inv.by_kind?.correctness)?inv.by_kind.correctness:'unavailable'} correctness checks · ${Number.isInteger(inv.by_kind?.perf)?inv.by_kind.perf:'unavailable'} timing/load checks · ${Array.isArray(catalog.checks)?catalog.checks.length:'unavailable'} feature/API check definitions are a subset of the registry. Scheduled production smoke is only a small subset. Repository unit/SDK/Go suites are separate.</div>`+
   `<details id=registered-checks ${open?'open':''} style="margin-top:12px"><summary>Browse all ${inv.registered_checks} registered benchmark checks</summary>`+
   tbl(['Check definition','Area','Kind','Cost'],inv.checks.map(c=>`<tr><td>${ckH(c.id)}</td><td>${esc(humanize(c.category))}</td><td>${esc(c.kind==='perf'?'Timing / benchmark':'Correctness')}</td><td>${esc(c.cost)}</td></tr>`))+`</details>`+
   `<details id=scenario-matrix ${scenarioOpen?'open':''} style="margin-top:12px"><summary>Browse ${(catalog.scenario_matrix?.scenarios||[]).length} bounded stress/recovery scenario definitions · not passing-test counts</summary>`+
   `<p class="sm dim">${esc(catalog.scenario_matrix?.scope||'Scenario catalog unavailable on this producer')}. Requested pressure is not achieved pressure; each receipt must prove generator progress, victim correctness, recovery and cleanup independently.</p>`+
   tbl(['Scenario starting point','Resource hypothesis','Requested pressure'],(catalog.scenario_matrix?.scenarios||[]).map(p=>`<tr><td>${esc(p.name)}<div class="sm dim">${esc(p.id)}</div></td><td>${esc(p.resource_hypothesis)}</td><td>${esc((p.spec?.load||[]).map(g=>g.gen+' '+(g.rate_x!=null?g.rate_x+'× arrivals':g.level||g.intensity)).join(' + '))} · ${esc(p.spec?.duration_s)} s stress / ${esc(p.spec?.recovery_s)} s recovery</td></tr>`))+`</details>`;
  }
  const m=catalog.measurements,latest=m?.runs?.[0];
  if(latest){
   const query=new URLSearchParams(location.search);query.set('source',source.id);query.set('run',latest.id);
   measurements.innerHTML=`<div class=h style="margin-top:0"><h2>Latest instrumented measurement receipt</h2><a class=s href="/loadlab?${esc(query.toString())}">Open all measurement detail →</a></div>`+
    `<div class=sm>${esc(latest.label||latest.id)} · ${esc(latest.target)} · <strong>${esc(latest.summary?.verdict||'UNPROVEN')}</strong> · recorded ${esc(latest.ended?new Date(latest.ended*1000).toLocaleString():'time unavailable')}</div>`+
    ((latest.summary?.verdict_reasons||[]).length?'<ul class=sm>'+latest.summary.verdict_reasons.slice(0,3).map(r=>`<li><strong>${esc(r.outcome)}</strong>: ${esc(r.detail)}</li>`).join('')+'</ul>':'')+
    tbl(['Latest independent receipt','Scenario / actual configuration','Overall','Post-load recovery'],(m.runs||[]).map(run=>{const e=run.summary?.evidence||{},q=new URLSearchParams(location.search);q.set('source',source.id);q.set('run',run.id);return `<tr><td><a href="/loadlab?${esc(q.toString())}">${esc(run.label||run.id)}</a></td><td>${esc(e.source?.scenario_id||'custom / legacy')} · ${e.source?.customized===true?'customized':'see identity evidence'}</td><td>${esc(run.summary?.verdict||'UNPROVEN')}</td><td>${esc(e.recovery?.verdict||'not measured')}</td></tr>`;}))+
    BenchEvidence.render(latest.summary?.evidence,{workflowName:id=>(catalog.workflows||[]).find(w=>w.id===id)?.name||humanize(id),generatorName:id=>(catalog.generators||[]).find(g=>g.id===id)?.name||humanize(id),checkName:ckText});
  }else measurements.innerHTML='<h2>Detailed measurement receipts</h2>'+BenchEvidence.render(null);
  const p=catalog.campaign,q=new URLSearchParams(location.search);q.set('source',source.id);q.delete('run');
  campaign.style.display='';
  if(!p||!p.available){campaign.textContent=p?.error||'No recorded correctness-campaign manifest; coverage is unproven.';return;}
  const states=p.states||{},verdicts=p.verdicts||{},active=Object.entries(states).filter(([s])=>!['done','failed','stopped','queued','missing'].includes(s)).reduce((n,[,v])=>n+v,0);
  campaign.innerHTML=`<div class=h style="margin-top:0"><h2>Correctness under load · current campaign</h2><a class=s href="/loadlab?${esc(q.toString())}">Open campaign evidence →</a></div><div class=stats>`+
   stat('Selected check IDs',p.selected_checks.length,`${p.excluded_checks.length} feature/API checks explicitly outside this campaign`)+
   stat('Valid passing observations',p.proven_checks.length,'Unique checks with a passing valid-load run and no recorded failure; not every load combination')+
   stat('Checks with failures',p.failed_checks.length,'Any failed attempt stays failed, even if another attempt passed','t-bad')+
   stat('Unproven checks',p.unproven_checks.length,'Queued, skipped, missing, or measured without valid load','t-warn')+`</div>`+
   `<div class=sm>${p.planned_runs} planned campaign runs · ${p.accepted_runs} accepted · ${verdicts.PASS||0} PASS · ${verdicts.FAIL||0} FAIL · ${verdicts.INVALID||0} INVALID · ${verdicts.UNPROVEN||0} unproven · ${active} active · ${states.queued||0} queued · ${p.unconfirmed_runs} unconfirmed</div>`+
   `<div class="sm dim" style="margin-top:6px">Run counts, distinct checks and repeated attempts are different units; they are not added together. Historical passes apply to their saved product/instrument, not automatically to newly changed check definitions. Source: ${esc(p.manifest)}.</div>`;
 }catch(e){if(!current())return;if(!opened)opened=detailState();if(!benchmarkLoaded)benchmark(null,benchmarkOptions);inventory.textContent='Complete benchmark inventory is unavailable; the production smoke subset is NOT the total.';campaign.style.display='';campaign.textContent='Current campaign coverage is unproven while its evidence source is unavailable.';measurements.textContent='Measurement receipts unavailable; no healthy values inferred.';}
 finally{if(current()){if(opened)restoreDetails(opened);enhanceRows();}}
}
let lastPanelFetch=null;
async function tick(){
 let d;try{const response=await fetch('/data'+location.search,{cache:'no-store'});if(!response.ok)throw new Error('Panel refresh failed');d=await response.json();}catch(e){$('upd').textContent='Refresh failed'+(lastPanelFetch?' · last fetch '+lastPanelFetch.toLocaleTimeString():' · no panel data');$('upd').className='upd t-warn';if(!lastPanelFetch){D={};render();show(hashState().tab);}return;}
 lastPanelFetch=new Date();$('upd').textContent='Panel fetched '+lastPanelFetch.toLocaleTimeString();$('upd').className='upd';
 D=d||{};render();show(hashState().tab);}
show(hashState().tab);tick();loadInventory();setInterval(tick,5000);setInterval(loadInventory,15000);
</script></body></html>""")))


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _authed(self):
        if not PANEL_PASS:
            return True
        h = self.headers.get("Authorization", "")
        if not h.startswith("Basic "):
            return False
        try:
            u, _, p = base64.b64decode(h[6:]).decode("utf-8", "ignore").partition(":")
        except Exception:
            return False
        return hmac.compare_digest(u, PANEL_USER) and hmac.compare_digest(p, PANEL_PASS)

    def do_GET(self):
        if not self._authed():
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="platinum bench panel"')
            self.end_headers(); self.wfile.write(b"auth required"); return
        asset = self.path.partition("?")[0]
        if asset in ("/assets/IoskeleyMono-Regular.woff2", "/assets/IoskeleyMono-SemiBold.woff2", "/assets/IoskeleyMono-LICENSE.txt"):
            name = asset.rsplit("/", 1)[1]
            try:
                with open(os.path.join(os.path.dirname(__file__), "assets", name), "rb") as f:
                    payload = f.read()
            except OSError:
                self._send(404, b"asset unavailable", "text/plain")
                return
            self._send(200, payload, "font/woff2" if name.endswith(".woff2") else "text/plain; charset=utf-8")
            return
        if self.path == "/loadlab" or self.path.startswith("/loadlab?"):
            self._send(200, loadlab_panel.HTML.encode(), "text/html; charset=utf-8")
            return
        if self.path.startswith("/loadlab/api/"):
            self._loadlab("GET", None)
            return
        if self.path == "/giga-dev-regressions.json" or self.path.startswith("/giga-dev-regressions.json?"):
            # the Dev deploy diff the panel polls from the bench CP, so an alert can link its raw source
            self._send(200, json.dumps(_devreg, indent=1).encode(), "application/json")
            return
        if self.path.startswith("/data"):
            runs, last = _ledger_tail()
            with _lock:
                body = json.dumps({"cp": list(_samples), "opt": _read_json(STATE), "runs": runs,
                                   "last_records": last, "knee": _read_json(KNEE),
                                   "fidelity": FIDELITY, "experiments": _read_json(EXPERIMENTS),
                                   "twin": _read_json(TWIN), "proposals": _proposals(), "suite": _suite,
                                   "leaderboard": _lb, "prodwatch": _read_json(PRODWATCH), "wins": _read_json(WINS), "giga": _giga, "devreg": _devreg, "meta_eval": _meta_eval,
                                   "findings": _read_json(FINDINGS)}).encode()
            self.send_response(200); self.send_header("content-type", "application/json")
            self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(200); self.send_header("content-type", "text/html; charset=utf-8")
            self.end_headers(); self.wfile.write(HTML.encode())


    def _send(self, code, body, ctype="application/json"):
        self.send_response(code); self.send_header("content-type", ctype)
        self.send_header("cache-control", "no-store"); self.end_headers(); self.wfile.write(body)

    def _loadlab(self, method, body):
        path, _, query = self.path[len("/loadlab/api/"):].partition("?")
        code, out = loadlab_panel.proxy(method, path, query, body)
        self._send(code, out)

    def do_POST(self):
        if not self._authed():
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="platinum bench panel"')
            self.end_headers(); self.wfile.write(b"auth required"); return
        if not self.path.startswith("/loadlab/api/"):
            self._send(404, b'{"error":"not found"}'); return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > loadlab_panel.MAX_BODY:
            self._send(413, b'{"error":"body too large"}'); return
        self._loadlab("POST", self.rfile.read(n) if n else b"")


if __name__ == "__main__":
    threading.Thread(target=_poller, daemon=True).start()
    threading.Thread(target=_suite_poller, daemon=True).start()
    print(f"benchboard :{PORT} -> CP {CP}, state {STATE}, ledger {LEDGER}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), H).serve_forever()
