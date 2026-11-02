"""Live observability for a running study — the modeler's instrument panel.

`watch` redraws a terminal dashboard every few seconds by polling the SQLite
study the runner is writing to (so it's live during a hill-climb). `report`
writes a self-contained HTML page with inline-SVG convergence + Pareto charts
and a <meta refresh> so a browser tab stays live. Dependency-free.
"""
from __future__ import annotations

import html
import time

from .study import Study

_BLOCKS = "▁▂▃▄▅▆▇█"


def snapshot(study: Study) -> dict:
    hist = study.history()
    objs = study.objectives or (list(hist[0]["objectives"].keys()) if hist else [])
    # running best-feasible scalar (convergence)
    conv, best = [], None
    for h in hist:
        if h["feasible"] and (best is None or h["scalar"] < best):
            best = h["scalar"]
        conv.append(best)
    feas_n = sum(1 for h in hist if h["feasible"])
    return {
        "objectives": objs,
        "done": len(hist),
        "running": study.count("running"),
        "pruned": study.count("pruned"),
        "feasible_pct": (100.0 * feas_n / len(hist)) if hist else 0.0,
        "cost": study.total_cost(),
        "best": study.best(),
        "convergence": conv,
        "pareto": [(tid, r.objectives) for tid, r in study.pareto()],
        "history": hist,
    }


def _spark(series) -> str:
    vals = [v for v in series if v is not None]
    if len(vals) < 2:
        return ""
    lo, hi = min(vals), max(vals)
    rng = (hi - lo) or 1.0
    return "".join(_BLOCKS[min(7, int((v - lo) / rng * 7))] for v in vals[-48:])


def _scatter(points, ox, oy, w=46, h=12) -> list[str]:
    if not points:
        return ["  (no feasible points yet)"]
    xs = [p[ox] for p in points]
    ys = [p[oy] for p in points]
    xlo, xhi = min(xs), max(xs)
    ylo, yhi = min(ys), max(ys)
    xr, yr = (xhi - xlo) or 1.0, (yhi - ylo) or 1.0
    grid = [[" "] * w for _ in range(h)]
    for p in points:
        cx = min(w - 1, int((p[ox] - xlo) / xr * (w - 1)))
        cy = h - 1 - min(h - 1, int((p[oy] - ylo) / yr * (h - 1)))
        grid[cy][cx] = "●"
    body = ["".join(row) for row in grid]
    body.append(f"  x={ox} [{xlo:.1f}..{xhi:.1f}]   y={oy} [{ylo:.1f}..{yhi:.1f}]")
    return body


def render_terminal(snap: dict) -> str:
    L = []
    L.append("\033[2J\033[H")  # clear + home
    L.append(f"\033[1mascent · live\033[0m    {time.strftime('%H:%M:%S')}")
    L.append(f"trials  done {snap['done']}  running {snap['running']}  pruned {snap['pruned']}"
             f"   feasible {snap['feasible_pct']:.0f}%   cost {snap['cost']:.1f}")
    if snap["best"]:
        _, _, r = snap["best"]
        objs = "  ".join(f"{k} {v:.3g}" for k, v in r.objectives.items())
        L.append(f"best    {objs}   ({'feasible' if r.truly_feasible else 'INFEASIBLE'})")
    cv = [v for v in snap["convergence"] if v is not None]
    if len(cv) >= 2:
        L.append(f"conv    {_spark(snap['convergence'])}   {cv[0]:.3g} → {cv[-1]:.3g}")
    objs = snap["objectives"]
    if len(objs) >= 2:
        pts = [o for _, o in snap["pareto"]]
        L.append(f"pareto  {len(pts)} pts")
        L.extend("  " + line for line in _scatter(pts, objs[0], objs[1]))
    return "\n".join(L)


def watch(db: str, interval: float = 2.0, once: bool = False) -> None:
    study = Study(db, objectives=[], weights={})
    while True:
        print(render_terminal(snapshot(study)), flush=True)
        if once:
            return
        try:
            time.sleep(interval)
        except KeyboardInterrupt:
            return


# --- HTML (inline SVG, live via meta-refresh) -------------------------------
def _svg_line(conv, w=640, h=180):
    vals = [v for v in conv if v is not None]
    if len(vals) < 2:
        return "<text x='10' y='20' fill='#888'>waiting for data…</text>"
    lo, hi = min(vals), max(vals)
    rng = (hi - lo) or 1.0
    n = len(vals)
    pts = " ".join(f"{10 + i/(n-1)*(w-20):.1f},{h-10 - (v-lo)/rng*(h-30):.1f}" for i, v in enumerate(vals))
    return (f"<polyline fill='none' stroke='#4f9dff' stroke-width='2' points='{pts}'/>"
            f"<text x='10' y='16' fill='#888' font-size='12'>best {vals[0]:.3g} → {vals[-1]:.3g}</text>")


def _svg_scatter(points, ox, oy, w=320, h=240):
    if not points:
        return "<text x='10' y='20' fill='#888'>no feasible points</text>"
    xs = [p[ox] for p in points]
    ys = [p[oy] for p in points]
    xlo, xhi = min(xs), max(xs)
    ylo, yhi = min(ys), max(ys)
    xr, yr = (xhi - xlo) or 1.0, (yhi - ylo) or 1.0
    dots = "".join(
        f"<circle cx='{20 + (p[ox]-xlo)/xr*(w-40):.1f}' cy='{h-20 - (p[oy]-ylo)/yr*(h-40):.1f}' "
        f"r='3' fill='#36d399'/>" for p in points)
    return (dots + f"<text x='10' y='{h-4}' fill='#888' font-size='11'>{ox} → {oy}</text>")


def render_html(snap: dict, db: str, interval: int = 3) -> str:
    objs = snap["objectives"]
    pts = [o for _, o in snap["pareto"]]
    best_txt = ""
    if snap["best"]:
        _, _, r = snap["best"]
        best_txt = "  ".join(f"{k}={v:.4g}" for k, v in r.objectives.items())
    scatter = (_svg_scatter(pts, objs[0], objs[1]) if len(objs) >= 2
               else "<text x='10' y='20' fill='#888'>single objective</text>")
    return f"""<!doctype html><html><head><meta charset=utf-8>
<meta http-equiv=refresh content={interval}>
<title>ascent · {html.escape(db)}</title>
<style>
:root{{color-scheme:dark}}
body{{background:#0d1117;color:#c9d1d9;font:14px/1.5 ui-monospace,Menlo,monospace;margin:0;padding:20px}}
h1{{font-size:15px;color:#8b949e;font-weight:600;margin:0 0 12px}}
.tiles{{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:16px}}
.tile{{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:10px 14px;min-width:92px}}
.tile b{{display:block;font-size:20px;color:#e6edf3}} .tile span{{color:#8b949e;font-size:11px}}
.panel{{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px;margin-bottom:14px}}
.panel h2{{font-size:12px;color:#8b949e;margin:0 0 8px;font-weight:600}}
.row{{display:flex;gap:14px;flex-wrap:wrap}}
</style></head><body>
<h1>ascent · live · {html.escape(db)} · refreshes {interval}s</h1>
<div class=tiles>
  <div class=tile><b>{snap['done']}</b><span>done</span></div>
  <div class=tile><b>{snap['running']}</b><span>running</span></div>
  <div class=tile><b>{snap['pruned']}</b><span>pruned</span></div>
  <div class=tile><b>{snap['feasible_pct']:.0f}%</b><span>feasible</span></div>
  <div class=tile><b>{snap['cost']:.1f}</b><span>eval cost</span></div>
  <div class=tile><b>{len(pts)}</b><span>pareto</span></div>
</div>
<div class=panel><h2>best &nbsp; {html.escape(best_txt)}</h2></div>
<div class=row>
  <div class=panel style='flex:2;min-width:320px'><h2>convergence (best feasible)</h2>
    <svg width=100% viewBox='0 0 640 180'>{_svg_line(snap['convergence'])}</svg></div>
  <div class=panel style='flex:1;min-width:300px'><h2>pareto front</h2>
    <svg width=100% viewBox='0 0 320 240'>{scatter}</svg></div>
</div>
</body></html>"""
