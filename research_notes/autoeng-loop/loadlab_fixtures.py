"""Fixture API answers for loadlab_check.js, from the mock engine: one running run, one finished run."""
import json, sys, time
import loadlab_panel as lp
m = lp._Mock()
spec = {"target": "lane", "duration_s": 120, "warmup_s": 10, "label": "fixture mix", "reps": 3,
        "load": [{"gen": "C2", "intensity": 1.0}, {"gen": "mix", "rate_x": 2.0}], "workflows": ["W1", "W5", "W7"], "checks": ["exec.rtt"]}
done = m.start(dict(spec, label="finished fixture"))["id"]; m.runs[done]["created"] = time.time() - 400
live = m.start(spec)["id"]; m.runs[live]["created"] = time.time() - 40
dev = m.start(dict(spec, target="dev", label="dev fixture (no host access)", load=[{"gen": "C1", "intensity": 0.5}, {"gen": "mix", "rate_x": 0.5}]))["id"]
m.runs[dev]["created"] = time.time() - 400
routes = {"catalog": m.catalog(), "runs": json.loads(m.handle("GET", "runs", "limit=50", None)[1])}
for rid in (live, done, dev):
    routes[f"runs/{rid}"] = m.detail(rid)
    routes[f"runs/{rid}/series"] = m.series(rid, 0)
    routes[f"runs/{rid}/events"] = m.events(rid, 0)
routes = {f"source/canonical/{path}": body for path, body in routes.items()}
routes["sources"] = {"default": "canonical", "sources": [
    {"id": "canonical", "label": "Canonical history", "read_only": False}]}
json.dump({"routes": routes, "source": "canonical", "check_runs": [live, done, dev]}, open(sys.argv[1], "w"))
