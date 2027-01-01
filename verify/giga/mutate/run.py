#!/usr/bin/env python3
"""Mutation score for giga: does each check catch the lie it claims to guard?

  python3 mutate/run.py --base dev --out /var/lib/giga/mutate/<stamp> [--mutations all|a,b] [--parallel 2]
  python3 mutate/run.py --report /var/lib/giga/mutate/<stamp> [--md verify/giga/MUTATION.md]

For each mutation it starts proxy.py in front of the base target's API, runs the checks
that guard that behaviour through it (a private targets file via GIGA_TARGETS; the shared
/opt/giga/targets.json is never edited), stops the proxy and deletes whatever the run left
behind (straight to the upstream, with the creator's key). `none` runs first: a check that
fails through the transparent proxy is a proxy artifact and is left out of the score.

A cell is CAUGHT when the check passed under `none` and failed (fail|error) under the
mutation; MISSED when it still passed. A mutation is caught when at least one of its
checks caught it. Latency mutations are caught when a timing the check records moved by
at least half the injected delay. A mutation the proxy never applied is NOT EXERCISED:
no check in its set reaches that path, which is a hole too.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import socket
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
GIGA = os.path.dirname(HERE)

EXEC = ["lifecycle.create_exec_delete", "exec.exit_code_and_streams", "exec.argv_and_string_forms", "exec.large_output",
        "exec.concurrent_execs", "exec.run_code_python_and_bash", "exec.timeout_honoured",
        "exec.deep.contract_identity_codes", "env.create_env_visible", "flow.agent_quick_session"]
FILES = ["files.write_read_list_stat_delete", "files.binary_10mib_roundtrip", "files.deep.native_crud_contract",
         "files.deep.stat_empty_file_has_size", "files.atomic_replace", "parity.files.native_vs_compat",
         "integrity.disk_file_survives_stop_start", "flow.agent_quick_session"]
LIFE = ["lifecycle.create_wait_running", "lifecycle.get_and_list", "lifecycle.stop_start_wait_params",
        "lifecycle.state_machine_conflicts", "lifecycle.delete_twice_then_404", "lifecycle.create_exec_delete",
        "integrity.disk_file_survives_stop_start", "integrity.stop_start_keeps_ram_process_clock", "lifecycle.pause_resume",
        "lifecycle.delete_stops_the_machine"]
ERR = ["errors.spec_validation_400", "errors.invalid_template_and_region", "errors.query_injection_no_500",
       "lifecycle.nonexistent_404", "files.missing_and_nul_paths", "files.deep.native_error_contracts",
       "env.patch_validation", "network.expose_error_contracts", "isolation.cross_org_refused",
       "isolation.unauthenticated_refused"]
AUTH = ["isolation.unauthenticated_refused", "isolation.cross_org_refused", "isolation.sandbox_routes_cross_org",
        "auth.api_key_expiry_enforced", "auth.api_key_scope_and_revocation", "auth.sandbox_scoped_key",
        "isolation.internal_routes_hidden"]
ENV = ["env.create_env_visible", "env.patch_merges_and_reaches_new_exec", "env.patch_survives_stop_start"]
META = ["errors.metadata_special_chars_roundtrip", "lifecycle.get_and_list"]
PERF = ["startkind.create.hot_template", "startkind.create.shape_small", "startkind.resume.local_fresh"]

SETS = {
    "exec_stdout_flip": EXEC, "exec_stdout_truncate": EXEC, "exec_exit_zero": EXEC, "exec_streams_swapped": EXEC,
    "exec_timeout_ignored": EXEC,
    "file_read_flip": FILES, "file_write_dropped": FILES, "file_stat_no_size": FILES,
    "list_drop_one": LIFE, "state_always_running": LIFE, "stop_lie": LIFE, "delete_lie": LIFE, "create_wrong_id": LIFE,
    "http500_5pct": LIFE + EXEC,
    "status_4xx_to_200_ok": ERR, "status_4xx_to_500": ERR,
    "metadata_dropped": META,
    "env_create_dropped": ENV, "env_patch_ignored": ENV,
    "auth_bypass": AUTH, "authz_cross_org": AUTH,
    "secret_value_leak": ["secrets.lifecycle_never_reveals_value", "secrets.binding_contract"],
    "key_token_relisted": ["auth.api_key_scope_and_revocation"],
    "exposure_flip_on_resume": ["network.exposure_mode_survives_stop_start"],
    "latency_create_800": PERF + ["lifecycle.create_wait_running"],
    "latency_start_800": PERF + ["lifecycle.stop_start_wait_params"],
    "latency_exec_300": PERF + ["exec.rtt"],
}
LATENCY_MS = {"latency_create_800": 800, "latency_start_800": 800, "latency_exec_300": 300}
RESOURCE_ROUTES = {"sec_": "/v1/secrets/", "wh_": "/v1/webhooks/", "key_": "/v1/auth/api-keys/",
                   "vol_": "/v1/volumes/", "tpl_": "/v1/templates/", "sbx_": "/v1/sandboxes/"}


def uniq(xs):
    return list(dict.fromkeys(xs))


def fp(key):
    return hashlib.sha256(key.encode()).hexdigest()[:12] if key else ""


def wait_port(port, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=1).close()
            return True
        except OSError:
            time.sleep(0.1)
    return False


def delete_upstream(api, key, path):
    r = urllib.request.Request(api + path, method="DELETE",
                               headers={"Authorization": f"Bearer {key}", "User-Agent": "giga-eval/1"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:  # noqa: BLE001
        return 0


def run_one(mut, checks, base, keyfiles, out, port, parallel, timeout):
    tfile = os.path.join(out, "targets.json")
    state = os.path.join(out, f"{mut}.state.jsonl")
    res = os.path.join(out, f"{mut}.jsonl")
    plog = open(os.path.join(out, f"{mut}.proxy.log"), "w")
    cmd = [sys.executable, os.path.join(HERE, "proxy.py"), "--upstream", base["api"], "--port", str(port),
           "--mutation", mut, "--state", state] + sum((["--key-file", k] for k in keyfiles), [])
    proxy = subprocess.Popen(cmd, stdout=plog, stderr=subprocess.STDOUT)
    try:
        if not wait_port(port):
            raise SystemExit(f"proxy for {mut} did not listen on {port}")
        t0 = time.time()
        env = {**os.environ, "GIGA_TARGETS": tfile}
        subprocess.run([sys.executable, "-u", os.path.join(GIGA, "giga.py"), "run", "--target", "devmut",
                        "--cost", "light", "--check", ",".join(checks), "--parallel", str(parallel), "--out", res],
                       env=env, cwd=GIGA, timeout=timeout, stdout=open(os.path.join(out, f"{mut}.giga.log"), "w"),
                       stderr=subprocess.STDOUT)
        wall = time.time() - t0
    except subprocess.TimeoutExpired:
        wall = timeout
    finally:
        proxy.send_signal(signal.SIGTERM)
        try:
            proxy.wait(10)
        except subprocess.TimeoutExpired:
            proxy.kill()
        plog.close()
    applied = 0
    for line in open(os.path.join(out, f"{mut}.proxy.log")):
        if line.startswith("{"):
            try:
                applied = json.loads(line).get("applied", 0)
            except ValueError:
                pass
    # whatever a lying create/delete left behind dies here, straight at the upstream
    keys = {fp(open(k).read().strip()): open(k).read().strip() for k in keyfiles}
    cleaned = 0
    if os.path.exists(state):
        rows = [json.loads(x) for x in open(state) if x.strip()]
        for r in sorted(rows, key=lambda r: 0 if r["id"].startswith("sbx_") else 1):
            route = next((p for pre, p in RESOURCE_ROUTES.items() if r["id"].startswith(pre)), None)
            key = keys.get(r["owner"])
            if route and key and delete_upstream(base["api"], key, route + r["id"]) in (200, 202, 204):
                cleaned += 1
    return {"mutation": mut, "applied": applied, "wall_s": round(wall), "cleaned": cleaned}


def load_results(path):
    out = {}
    if not os.path.exists(path):
        return out
    for x in open(path):
        if not x.strip():
            continue
        r = json.loads(x)
        if not r.get("header"):
            out[r["check"]] = r
    return out


def med(v):
    return statistics.median(v) if v else None


def score(out):
    meta = json.load(open(os.path.join(out, "runs.json")))
    ctrl = load_results(os.path.join(out, "none.jsonl"))
    matrix, rows = {}, []
    for mut, info in meta["runs"].items():
        if mut == "none":
            continue
        got = load_results(os.path.join(out, f"{mut}.jsonl"))
        cells = {}
        for c in SETS[mut]:
            base, r = ctrl.get(c), got.get(c)
            if not base or base["status"] != "pass":
                cells[c] = "n/a (fails without mutation)" if base else "n/a (no control)"
                continue
            if not r or r["status"] == "skip":
                cells[c] = "n/a (skipped)"
                continue
            if r["status"] in ("fail", "error"):
                cells[c] = "CAUGHT"
                continue
            if mut in LATENCY_MS:
                # A shift counts when the median moved by half the injected delay AND by more
                # than the control's own spread (2 x MAD): one lucky sample is not a detection.
                moved = []
                for k, v in r.get("timings", {}).items():
                    bv = base.get("timings", {}).get(k, [])
                    b, m = med(bv), med(v)
                    if b is not None and m is not None:
                        floor = 2 * med([abs(x - b) for x in bv]) if len(bv) > 1 else 0.0
                        moved.append((k, m - b, floor, len(bv)))
                hits = [x for x in moved if x[1] >= LATENCY_MS[mut] / 2 and x[1] > x[2]]
                if hits:
                    k, d, fl, n = max(hits, key=lambda x: x[1])
                    cells[c] = f"CAUGHT (+{d:.0f} ms {k}, n={n}, noise {fl:.0f} ms)"
                    continue
                best = max(moved, key=lambda x: x[1]) if moved else None
                cells[c] = (f"missed (best {best[1]:+.0f} ms {best[0]}, n={best[3]}, noise {best[2]:.0f} ms)" if best
                            else "missed (no timing)")
                continue
            cells[c] = "missed"
        valid = [v for v in cells.values() if not v.startswith("n/a")]
        caught = any(v.startswith("CAUGHT") for v in valid)
        verdict = ("NOT EXERCISED" if info.get("applied", 0) == 0 else
                   "CAUGHT" if caught else ("MISSED" if valid else "NO VALID CHECK"))
        matrix[mut] = {"verdict": verdict, "applied": info.get("applied", 0), "cells": cells}
        rows.append((mut, verdict))
    scored = [v for _, v in rows if v in ("CAUGHT", "MISSED", "NOT EXERCISED")]
    s = sum(v == "CAUGHT" for v in scored)
    res = {"ts": time.time(), "out": out, "score": f"{s}/{len(scored)}", "caught": s, "total": len(scored),
           "control_fails": sorted(c for c, r in ctrl.items() if r["status"] != "pass"), "matrix": matrix}
    json.dump(res, open(os.path.join(out, "matrix.json"), "w"), indent=1)
    return res


def markdown(res):
    from proxy import MUTATIONS
    lines = [f"Mutation score: **{res['score']}** mutations caught (run `{os.path.basename(res['out'])}`).", "",
             "| mutation | what the API does | applied | verdict | caught by |", "|---|---|---|---|---|"]
    for mut, m in res["matrix"].items():
        by = [c for c, v in m["cells"].items() if v.startswith("CAUGHT")]
        lines.append(f"| `{mut}` | {MUTATIONS[mut]} | {m['applied']} | {m['verdict']} | "
                     f"{', '.join(f'`{c}`' for c in by) if by else '—'} |")
    lines += ["", "Checks that fail without any mutation (left out of the score): "
              + (", ".join(f"`{c}`" for c in res["control_fails"]) or "none") + "."]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="dev")
    ap.add_argument("--out")
    ap.add_argument("--mutations", default="all")
    ap.add_argument("--parallel", type=int, default=2)
    ap.add_argument("--port", type=int, default=18080)
    ap.add_argument("--timeout", type=int, default=1800)
    ap.add_argument("--report")
    ap.add_argument("--md")
    a = ap.parse_args()
    sys.path.insert(0, HERE)
    if a.report:
        res = score(a.report)
        md = markdown(res)
        print(md)
        if a.md:
            open(a.md, "w").write(md + "\n")
        return
    tpath = os.environ.get("GIGA_TARGETS", os.path.join(GIGA, "targets.json"))
    base = json.load(open(tpath))[a.base]
    keyfiles = [base["key_file"]] + ([base["meta"]["other_key_file"]] if base.get("meta", {}).get("other_key_file") else [])
    os.makedirs(a.out, exist_ok=True)
    json.dump({"devmut": {**base, "api": f"http://127.0.0.1:{a.port}"}}, open(os.path.join(a.out, "targets.json"), "w"), indent=1)
    muts = list(SETS) if a.mutations == "all" else a.mutations.split(",")
    runs_path = os.path.join(a.out, "runs.json")
    meta = json.load(open(runs_path)) if os.path.exists(runs_path) else {"base": a.base, "runs": {}}
    if "none" not in meta["runs"]:
        allc = uniq(c for k, m in SETS.items() for c in m if a.mutations == "all" or k in muts)
        meta["runs"]["none"] = run_one("none", allc, base, keyfiles, a.out, a.port, a.parallel, a.timeout * 2)
        json.dump(meta, open(runs_path, "w"), indent=1)
        print(json.dumps(meta["runs"]["none"]), flush=True)
    ctrl = load_results(os.path.join(a.out, "none.jsonl"))
    for mut in muts:
        if mut == "none" or mut in meta["runs"]:
            continue
        checks = [c for c in uniq(SETS[mut]) if ctrl.get(c, {}).get("status") == "pass"]
        if not checks:
            meta["runs"][mut] = {"mutation": mut, "applied": 0, "skipped": "no check passes the control"}
        else:
            meta["runs"][mut] = run_one(mut, checks, base, keyfiles, a.out, a.port, a.parallel, a.timeout)
        json.dump(meta, open(runs_path, "w"), indent=1)
        print(json.dumps(meta["runs"][mut]), flush=True)
    res = score(a.out)
    print(markdown(res))


if __name__ == "__main__":
    main()
