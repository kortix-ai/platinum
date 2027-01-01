"""Deep checks: the Daytona- and E2B-compatible APIs, driven the way a migrating user drives them.

Two layers:
  * the REAL vendor SDKs, run exactly as docs/sdk/daytona.md tells users to point them
    (DAYTONA_API_URL=<api>/api/daytona, DAYTONA_API_KEY=<pt key>; E2B_API_URL=<api>/api/e2b,
    E2B_API_KEY=<pt key>), plus our own published clients (platinum-sdk, @platinum-dev/sdk,
    the pt CLI and `pt mcp start`) for the native-vs-compat parity of the core flow;
  * direct REST through Ctx.req for every compat operation under every mount
    (/api/daytona/{sandbox,toolbox}..., the root /sandbox, /toolbox aliases, /api/e2b/...),
    with response contracts, persistence across stop/start/pause/archive/fork, typed error
    contracts, boundaries and timings.

Coverage: Ctx.req only sees what goes through it, so SDK-driven checks are NOT counted; every
operation they drive is also hit directly by a REST check here. Multipart and unauthenticated
calls go through _raw(), which records into ctx.calls the same way Ctx.req does.

The SDKs live outside the repo, under GIGA_SDK_DIR (default /opt/giga-sdk), pinned:
    cd /opt/giga-sdk && bun add @daytona/sdk@0.199.0 e2b@2.35.0 @platinum-dev/sdk@0.9.0 @platinum-dev/cli@0.6.0
    python3 -m venv py && py/bin/pip install daytona==0.224.1 e2b==2.56.0 platinum-sdk==0.5.0
(@daytona/sdk and e2b are the pins of verify/compat/run.sh; the TS harness is
verify/compat/daytona_ts.mjs, copied next to node_modules so it resolves them.) A check whose
SDK is missing Skips. The Python flows are in this file (run as __main__ by the venv).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from checks_deep_account import mutating
from core import Fail, Skip, check, clock
import gutil

D = "/api/daytona"           # documented Daytona base; also mirrored at the API root
E = "/api/e2b"
MOUNTS = (D, "")
SDK_DIR = os.environ.get("GIGA_SDK_DIR", "/opt/giga-sdk")
PY = os.path.join(SDK_DIR, "py", "bin", "python")
HERE = os.path.dirname(os.path.abspath(__file__))


# ---------------------------------------------------------------- helpers

def _q(v):
    return urllib.parse.quote(str(v), safe="/")


def _raw(ctx, method, path, data=None, headers=None, timeout=60, auth=True):
    """gutil.raw, but recorded for coverage like Ctx.req (path without its query)."""
    t0 = clock()
    code, body = gutil.raw(ctx, method, path, data=data, headers=headers, timeout=timeout, auth=auth)
    ctx.calls.append((method.upper(), path.split("?")[0], code))
    return code, body, (clock() - t0) * 1000.0


def _multipart(fields):
    """[(name, filename|None, bytes)] -> (content-type, body)."""
    b = "giga" + uuid.uuid4().hex
    out = []
    for name, fn, data in fields:
        disp = f'form-data; name="{name}"' + (f'; filename="{fn}"' if fn else "")
        out.append(f"--{b}\r\nContent-Disposition: {disp}\r\n"
                   + ("Content-Type: application/octet-stream\r\n" if fn else "") + "\r\n")
        out.append(data)
        out.append("\r\n")
    out.append(f"--{b}--\r\n")
    return f"multipart/form-data; boundary={b}", b"".join(x.encode() if isinstance(x, str) else x for x in out)


def _typed(code, b, want, what, problems=None):
    """A machine-readable error: the wanted status (int or set) and a `code` field
    (Daytona: {statusCode, message, code}; E2B: {code: <status>, message})."""
    wants = want if isinstance(want, (set, tuple)) else {want}
    ok = code in wants and isinstance(b, dict) and b.get("code") not in (None, "") and b.get("message") not in (None, "")
    if not ok:
        msg = f"{what}: wanted {sorted(wants)} with a machine code, got HTTP {code}: {str(b)[:160]}"
        if problems is None:
            raise Fail(msg)
        problems.append(msg)
    return ok


def _tb(mount, sid, rest):
    return f"{mount}/toolbox/{sid}{rest}"


def _reg(ctx, cid):
    """Register a compat-created sandbox for the runner's cleanup. Compat ids are the lowercase
    ULID; the native DELETE the runner uses only resolves `sbx_<ULID>`."""
    nid = cid if cid.startswith("sbx_") else "sbx_" + cid.upper()
    if nid not in ctx.sandboxes:
        ctx.sandboxes.append(nid)
        ctx.created += 1


def _e2b_create(ctx, body, timeout=180, path=f"{E}/sandboxes"):
    """POST /api/e2b/sandboxes (or path=/api/e2b/v2/sandboxes, where Python e2b >= 2.x posts). A
    failed create is checked for a sandbox it made anyway (tagged with a nonce), which is
    registered for cleanup and named in the Fail."""
    nonce = uuid.uuid4().hex[:10]
    body = {**body, "metadata": {"giga_run": ctx.run_id, "giga_nonce": nonce, **(body.get("metadata") or {})}}
    if ctx.created >= ctx.t.budget_sandboxes:
        raise Skip(f"budget: {ctx.t.budget_sandboxes} sandboxes per run on {ctx.t.name}")
    code, b, ms = ctx.req("POST", path, body, timeout=timeout)
    if code == 404 and isinstance(b, dict) and b.get("code") == "not_found":
        raise Skip("E2B compat is off on this target (flags.compat_e2b_enabled)")
    if code == 201 and isinstance(b, dict) and b.get("sandboxID"):
        _reg(ctx, b["sandboxID"])
        return b, ms
    time.sleep(2)
    _, ls, _ = ctx.req("GET", f"{E}/sandboxes?metadata={urllib.parse.quote('giga_nonce=' + nonce)}", timeout=60)
    orphans = [x.get("sandboxID") for x in ls if isinstance(x, dict)] if isinstance(ls, list) else []
    for o in orphans:
        _reg(ctx, o)
    raise Fail(f"e2b create ({path}) -> HTTP {code}: {str(b)[:200]}" + (f"; the failed create still made {len(orphans)} running "
                                                               f"sandbox(es) {orphans} (billed, invisible to the caller)" if orphans else ""))


def _dcreate(ctx, mount=D, wait=True, **extra):
    """Create through the Daytona surface; registered for cleanup like ctx.create."""
    if ctx.created >= ctx.t.budget_sandboxes:
        raise Skip(f"budget: {ctx.t.budget_sandboxes} sandboxes per run on {ctx.t.name}")
    cpu, ram, disk = ctx.t.shape
    body = {"snapshot": ctx.t.template, "cpu": cpu, "memory": max(1, ram // 1024), "disk": disk,
            "labels": {"giga_run": ctx.run_id}, **extra}
    t0 = clock()
    code, b, ms = ctx.req("POST", f"{mount}/sandbox", body, timeout=180)
    if code != 200 or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"daytona create via {mount or '/'} -> HTTP {code}: {str(b)[:200]}")
    _reg(ctx, b["id"])
    ctx.time("daytona_create_http", ms)
    if wait:
        _dwait(ctx, b["id"], {"started"}, mount=mount)
        ctx.time("daytona_create_to_started", (clock() - t0) * 1000)
    return b


def _dget(ctx, sid, mount=D):
    code, b, _ = ctx.req("GET", f"{mount}/sandbox/{sid}", timeout=30)
    return code, b


def _dwait(ctx, sid, states, timeout=300, mount=D):
    end, last = time.time() + timeout, None
    while time.time() < end:
        code, b = _dget(ctx, sid, mount)
        if code == 200 and isinstance(b, dict):
            last = b.get("state")
            if last in states:
                return b
            if last in ("error", "build_failed") and "error" not in states:
                raise Fail(f"{sid}: daytona state {last} while waiting for {sorted(states)}: {str(b)[:200]}")
        time.sleep(0.5)
    raise Fail(f"{sid}: daytona state {last!r} after {timeout}s, wanted {sorted(states)}")


def _dexec(ctx, sid, cmd, mount=D, **kw):
    code, b, ms = ctx.req("POST", _tb(mount, sid, "/process/execute"), {"command": cmd, **kw}, timeout=120)
    if code != 200 or not isinstance(b, dict) or "exitCode" not in b:
        raise Fail(f"toolbox execute {cmd[:50]!r} -> HTTP {code}: {str(b)[:200]}")
    return b, ms


def _upload_raw(ctx, sid, path, data, mount=D, op="upload-v2"):
    code, b, ms = _raw(ctx, "POST", _tb(mount, sid, f"/files/{op}?path={_q(path)}"), data=data,
                       headers={"Content-Type": "application/octet-stream"}, timeout=300)
    if code != 200:
        raise Fail(f"toolbox {op} {path} -> HTTP {code}: {b[:160]!r}")
    return ms


def _download(ctx, sid, path, mount=D, expect=200):
    code, b, ms = _raw(ctx, "GET", _tb(mount, sid, f"/files/download?path={_q(path)}"), timeout=300)
    if expect is not None and code != expect:
        raise Fail(f"toolbox download {path} -> HTTP {code} (wanted {expect}): {b[:160]!r}")
    return code, b, ms


def _ewait(ctx, sid, states, timeout=300):
    end, last = time.time() + timeout, None
    while time.time() < end:
        code, b, _ = ctx.req("GET", f"{E}/sandboxes/{sid}", timeout=30)
        if code == 200 and isinstance(b, dict):
            last = b.get("state")
            if last in states:
                return b
        time.sleep(0.5)
    raise Fail(f"{sid}: e2b state {last!r} after {timeout}s, wanted {sorted(states)}")


def _sdk_env(ctx, **extra):
    """Child env: the target key travels in the environment, never argv.

    PT_TEMPLATE is meta.sdk_template when the target names one. The SDK flows create with the
    template's own shape, and the bench's kortix-twin is 4 vCPU / 8 GB a box on one 8-CPU host:
    in the parallel pass compat.own_clients_core_flow's create answered 503 no capacity and the
    Daytona TS fork 503 'host saturated' (2026-10-18). What these checks prove is the client
    surface, not the image, so the bench runs them on pt-base as Dev does."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("DAYTONA_", "E2B_", "PT_", "PLATINUM_"))}
    env.update({"PT_TEMPLATE": ctx.t.meta.get("sdk_template") or ctx.t.template, "GIGA_RUN": ctx.run_id,
                "PLATINUM_NO_UPDATE_NOTIFIER": "1", **extra})
    return env


def _rows(text):
    """PASS/FAIL/SKIP/WARN rows printed by the SDK harnesses."""
    rows = []
    for line in text.splitlines():
        head = line[:4]
        if head in ("PASS", "FAIL", "SKIP", "WARN"):
            op, _, detail = line[4:].strip().partition("  — ")
            rows.append((head, op.strip(), detail.strip()))
    return rows


def _judge_rows(ctx, rows, rc, out, err, sdk):
    for kind in ("PASS", "FAIL", "SKIP", "WARN"):
        ctx.metric(f"{sdk}_{kind.lower()}", sum(r[0] == kind for r in rows))
    for line in out.splitlines():
        if line.startswith("TIME "):
            _, name, ms = line.split()
            ctx.time(f"{sdk}_{name}", float(ms))
        elif line.startswith("SANDBOX "):
            _reg(ctx, line.split()[1])
    for r in rows:
        if r[0] in ("SKIP", "WARN"):
            ctx.note(f"{sdk} {r[0]} {r[1]}: {r[2][:160]}")
    fails = [r for r in rows if r[0] == "FAIL"]
    if not rows:
        raise Fail(f"{sdk}: no result rows (exit {rc}): {(err or out)[-400:]}")
    if fails:
        raise Fail(f"{sdk}: {len(fails)}/{len(rows)} FAIL: " + " | ".join(f"{op}: {d[:110]}" for _, op, d in fails))
    if rc not in (0, None):
        raise Fail(f"{sdk}: exit {rc} with no FAIL row: {(err or out)[-300:]}")


def _need_bun_pkg(pkg):
    if not shutil.which("bun"):
        raise Skip("needs bun")
    if not os.path.isdir(os.path.join(SDK_DIR, "node_modules", *pkg.split("/"))):
        raise Skip(f"{pkg} not installed under {SDK_DIR} (see the module docstring)")


def _need_py_pkg(mod):
    if not os.path.exists(PY):
        raise Skip(f"no SDK venv at {PY} (see the module docstring)")
    r = subprocess.run([PY, "-c", f"import {mod}"], capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise Skip(f"{mod} not installed in {PY}")


def _run_flow(ctx, flow, env, timeout=1500):
    """Run one of the __main__ flows in the SDK venv. Everything it creates carries a nonce
    label, so sandboxes from a create the SDK saw fail are still found and cleaned up."""
    nonce = uuid.uuid4().hex[:10]
    try:
        r = subprocess.run([PY, os.path.abspath(__file__), flow], capture_output=True, text=True,
                           timeout=timeout, env={**env, "GIGA_NONCE": nonce}, cwd=SDK_DIR)
    finally:
        with ctx.cleanup_phase():
            _, ls, _ = ctx.req("GET", f"{E}/sandboxes?metadata={urllib.parse.quote('giga_nonce=' + nonce)}", timeout=60)
            for x in ls if isinstance(ls, list) else []:
                _reg(ctx, x.get("sandboxID", ""))
    return r.returncode, r.stdout, r.stderr


# ---------------------------------------------------------------- the real vendor SDKs


def page_two_verdict(p1: dict, p2: dict) -> str:
    """'ok', 'shifted' (page 2 repeats page 1 while the org's total grew between the reads: a sandbox created
    meanwhile moved the offset cursor, which is the cursor's contract, not a bug) or 'repeat' (it repeats page 1
    with the set unchanged: a real paging bug). PR #3355's lane run 2026-11-14: a parallel check created a box in
    the lane org between the two reads and this check failed 'repeats page 1'."""
    a = ((p1 or {}).get("items") or [{}])[0].get("id")
    b = ((p2 or {}).get("items") or [{}])[0].get("id")
    if a is None or a != b:
        return "ok"
    t1, t2 = (p1 or {}).get("total"), (p2 or {}).get("total")
    return "shifted" if isinstance(t1, int) and isinstance(t2, int) and t2 > t1 else "repeat"


def _check_page_two(ctx, m, tries=3):
    """List limit=1, then page 2 by its cursor: page 2 must not repeat page 1. The lane org is shared with checks
    creating boxes in parallel, so a repeat the org's growth explains is read again (up to `tries`)."""
    for _ in range(tries):
        code, p1, _ = ctx.req("GET", f"{m}/sandbox?limit=1", timeout=60)
        if code != 200 or len((p1 or {}).get("items") or []) != 1:
            raise Fail(f"list limit=1 -> HTTP {code}: {str(p1)[:160]}")
        cur = p1.get("nextCursor") or p1.get("cursor")
        if not cur:
            return
        code, p2, _ = ctx.req("GET", f"{m}/sandbox?limit=1&cursor={_q(cur)}", timeout=60)
        if code != 200:
            raise Fail(f"list page 2 -> HTTP {code}: {str(p2)[:160]}")
        v = page_two_verdict(p1, p2)
        if v == "ok":
            return
        if v == "repeat":
            # An unchanged total is not an unchanged set: in the shared lane org one parallel check's create and
            # another's delete between the two reads keep the total and still move the offset cursor, so page 2
            # shows page 1's box (PR #3406's lane run 2026-11-17, six-wide heavy tier, total 40). Read page 1
            # again: a different newest box means the set moved, which the cursor's contract allows.
            first = ((p1.get("items") or [{}])[0]).get("id")
            code, p1b, _ = ctx.req("GET", f"{m}/sandbox?limit=1", timeout=60)
            now = (((p1b or {}).get("items") or [{}])[0]).get("id") if code == 200 else first
            if now == first:
                raise Fail(f"list page 2 repeats page 1 with the set unchanged (total {p1.get('total')}): {str(p2)[:160]}")
            ctx.note(f"{m} page 2 repeated page 1 while the org's newest box changed {first} -> {now}: read again")
            continue
        ctx.note(f"{m} page 2 repeated page 1 while the org grew {p1.get('total')} -> {p2.get('total')}: read again")
    raise Fail(f"list page 2 kept repeating page 1 over {tries} reads while the org kept changing")

@check("compat.daytona_ts_sdk", "compat", cost="heavy", needs=("compat",))
def daytona_ts_sdk(ctx):
    """The real @daytona/sdk (TS, pinned by verify/compat/run.sh) through verify/compat/daytona_ts.mjs:
    create, exec, codeRun, sessions, fs incl. move/upload/permissions, preview link, autostop,
    metrics, network, fork, archive and every documented GAP answering 501. Any FAIL row fails."""
    _need_bun_pkg("@daytona/sdk")
    # The repo's copy wins over whatever sits in SDK_DIR: verify/compat next to verify/giga in a
    # checkout, or compat/ inside the deployed /opt/giga (giga-sync.sh ships it there). Before
    # that, the bench CP ran a hand-copied 2026-10-16 harness and no daytona_ts.mjs fix reached it.
    src = next((p for p in (os.path.join(HERE, "compat", "daytona_ts.mjs"), os.path.join(HERE, "..", "compat", "daytona_ts.mjs"))
                if os.path.exists(p)), None)
    dst = os.path.join(SDK_DIR, "daytona_ts.mjs")
    if src:
        shutil.copyfile(src, dst)
        ctx.metric("daytona_ts_harness", hashlib.sha256(open(src, "rb").read()).hexdigest()[:12])
    if not os.path.exists(dst):
        raise Skip(f"no daytona_ts.mjs in {SDK_DIR} or verify/compat")
    t0 = clock()
    r = subprocess.run(["bun", dst], capture_output=True, text=True, timeout=1500, cwd=SDK_DIR,
                       env=_sdk_env(ctx, DAYTONA_API_URL=ctx.t.api + D, DAYTONA_API_KEY=ctx.t.key))
    ctx.time("daytona_ts_suite", (clock() - t0) * 1000)
    rows = _rows(r.stdout)
    for _, op, d in rows:
        if op == "daytona.create" and "id=" in d:
            _reg(ctx, d.split("id=")[1].split()[0])
    _judge_rows(ctx, rows, r.returncode, r.stdout, r.stderr, "daytona_ts")


@check("compat.daytona_py_sdk", "compat", cost="heavy", needs=("compat",))
def daytona_py_sdk(ctx):
    """The real `daytona` Python SDK (pip, pinned in the docstring) as a migrating user runs it:
    create from a snapshot, exec/code_run, fs upload/download/list/info/move/permissions/find/
    search/replace/delete, preview link, lifecycle timers, stop -> start keeps the files,
    sessions, list/get, labels GAP 501, delete -> get raises."""
    _need_py_pkg("daytona")
    rc, out, err = _run_flow(ctx, "--daytona-py-flow",
                             _sdk_env(ctx, DAYTONA_API_URL=ctx.t.api + D, DAYTONA_API_KEY=ctx.t.key))
    _judge_rows(ctx, _rows(out), rc, out, err, "daytona_py")


@check("compat.e2b_py_sdk", "compat", cost="heavy", needs=("compat",))
def e2b_py_sdk(ctx):
    """The real `e2b` Python SDK against /api/e2b: create, get_info, list, set_timeout, pause,
    connect (which resumes in E2B), kill -> get_info raises. The envd half (commands, files)
    runs only when the create response names a domain; compat.e2b_envd_domain owns that gap."""
    _need_py_pkg("e2b")
    rc, out, err = _run_flow(ctx, "--e2b-py-flow", _sdk_env(ctx, E2B_API_URL=ctx.t.api + E, E2B_API_KEY=ctx.t.key))
    _judge_rows(ctx, _rows(out), rc, out, err, "e2b_py")


@check("compat.e2b_envd_domain", "compat", cost="heavy", needs=("compat",))
def e2b_envd_domain(ctx):
    """The real E2B SDKs reach a sandbox's process/filesystem API at https://49983-<id>.<domain>.
    With E2B compat enabled, create must name that domain and it must answer envd /health;
    without it every commands/files call of a migrated app fails."""
    b, _ = _e2b_create(ctx, {"templateID": ctx.t.template, "timeout": 300})
    sid = b["sandboxID"]
    dom = b.get("domain")
    ctx.metric("domain", dom)
    if not dom:
        raise Fail("E2B compat is enabled but create names no envd domain (domain=%r; PT_E2B_DOMAIN unset): the real "
                   "e2b SDK can create/list/pause/kill, but every sandbox.commands / sandbox.files call has no host "
                   "to reach" % (dom,))
    _ewait(ctx, sid, {"running"})
    url = f"https://49983-{sid}.{dom}/health"
    if not gutil.resolvable(url):
        raise Fail(f"envd host for {sid} does not resolve ({url})")
    # The SDK sends the create's envdAccessToken as X-Access-Token on every envd call, /health
    # included, so that is how the probe asks too. Without it this server answers 401, which
    # is not the contract under test (it failed exactly that way on Dev, 2026-10-18, the day
    # Dev got its E2B domain, while the real SDK's commands/files rows passed 10/10).
    tok = b.get("envdAccessToken")
    if not tok:
        raise Fail(f"e2b create names domain {dom!r} but no envdAccessToken: the SDK cannot authenticate to envd")
    code, body = gutil.raw(ctx, "GET", url, absolute=True, auth=False, timeout=30, headers={"X-Access-Token": tok})
    if code not in (200, 204):
        raise Fail(f"envd /health {url} with the create's access token -> HTTP {code}: {body[:160]!r}")
    code, _ = gutil.raw(ctx, "GET", url, absolute=True, auth=False, timeout=30, headers={"X-Access-Token": tok[:-4] + "AAAA"})
    ctx.metric("envd_forged_token_status", code)
    if code in (200, 204):
        raise Fail(f"envd /health accepted a forged access token (HTTP {code}): the envd channel is not authenticated")


# ---------------------------------------------------------------- Daytona REST, every operation

@check("compat.daytona_rest_sandbox", "compat", cost="heavy", needs=("compat",))
def daytona_rest_sandbox(ctx):
    """Every Daytona sandbox read/settings operation on BOTH mounts (/api/daytona/sandbox and
    /sandbox): get, list + label filter + paging, the three lifecycle timers, preview-url,
    toolbox-proxy-url, network-settings get/post (block-all actually blocks, then lifts),
    telemetry metrics, delete -> typed 404. Contracts asserted on every response."""
    cpu, ram, disk = ctx.t.shape
    b = _dcreate(ctx, env={"GIGA_ENV": "d1"})
    sid = b["id"]
    for k in ("id", "state", "snapshot", "cpu", "memory", "disk", "labels", "env", "toolboxProxyUrl", "createdAt"):
        if k not in b:
            raise Fail(f"create response lacks {k}: {sorted(b)}")
    if (b.get("cpu"), b.get("memory"), b.get("snapshot")) != (cpu, max(1, ram // 1024), ctx.t.template):
        raise Fail(f"create echoed cpu/memory/snapshot {b.get('cpu')}/{b.get('memory')}/{b.get('snapshot')}, "
                   f"asked {cpu}/{max(1, ram // 1024)}/{ctx.t.template}")
    r, _ = _dexec(ctx, sid, "echo $GIGA_ENV")
    if r.get("result", "").strip() != "d1":
        raise Fail(f"create env GIGA_ENV not in the guest: {r}")
    seen = {}
    for m in MOUNTS:
        code, g = _dget(ctx, sid, m)
        if code != 200 or g.get("id") != sid or g.get("state") != "started":
            raise Fail(f"GET {m}/sandbox/{sid} -> HTTP {code}: {str(g)[:200]}")
        seen[m] = (g["id"], g["cpu"], g["memory"], g["snapshot"])
        lab = urllib.parse.quote(json.dumps({"giga_run": ctx.run_id}))
        code, lst, ms = ctx.req("GET", f"{m}/sandbox?labels={lab}&limit=100", timeout=60)
        ctx.time("daytona_list", ms)
        items = lst.get("items") if isinstance(lst, dict) else lst
        if code != 200 or not isinstance(items, list) or sid not in {i.get("id") for i in items}:
            raise Fail(f"list {m}/sandbox?labels=giga_run -> HTTP {code}, {sid} missing: {str(lst)[:200]}")
        _check_page_two(ctx, m)
    if seen[D] != seen[""]:
        raise Fail(f"the two mounts disagree: {seen}")
    # lifecycle timers (Daytona minutes; archive/delete round up to whole days on Platinum)
    for m, (auto_stop, auto_archive, auto_delete) in zip(MOUNTS, ((30, 2880, 1440), (45, 4320, 2880))):
        for op, val, field in (("autostop", auto_stop, "autoStopInterval"), ("autoarchive", auto_archive, "autoArchiveInterval"),
                               ("autodelete", auto_delete, "autoDeleteInterval")):
            code, r, _ = ctx.req("POST", f"{m}/sandbox/{sid}/{op}/{val}", timeout=60)
            if code != 200:
                raise Fail(f"{m}/sandbox/{{id}}/{op}/{val} -> HTTP {code}: {str(r)[:160]}")
            code, g = _dget(ctx, sid, m)
            if g.get(field) != val:
                raise Fail(f"{op}/{val} via {m or '/'}: sandbox {field} reads {g.get(field)}")
    # preview link + toolbox proxy url
    for m in MOUNTS:
        code, pv, ms = ctx.req("GET", f"{m}/sandbox/{sid}/ports/3000/preview-url", timeout=60)
        ctx.time("daytona_preview_url", ms)
        if code != 200 or not str(pv.get("url", "")).startswith("https://") or pv.get("sandboxId") != sid or "token" not in pv:
            raise Fail(f"preview-url via {m or '/'} -> HTTP {code}: {str(pv)[:200]}")
        code, tp, _ = ctx.req("GET", f"{m}/sandbox/{sid}/toolbox-proxy-url", timeout=60)
        # The proxy URL must be the API the caller reached (scheme included): https on dev/prod,
        # and the plain-http loopback the bench harness itself calls (it failed on a bare
        # "https://" test there, 2026-10-17, while answering exactly the caller's origin).
        if code != 200 or not str(tp.get("url", "")).startswith(ctx.t.api + "/"):
            raise Fail(f"toolbox-proxy-url via {m or '/'} -> HTTP {code}, wanted a URL under {ctx.t.api}: {str(tp)[:200]}")
        code, v, _ = ctx.req("GET", tp["url"].replace(ctx.t.api, "").rstrip("/") + f"/{sid}/version", timeout=60)
        if code != 200:
            raise Fail(f"the advertised toolbox proxy {tp['url']} does not serve /{{id}}/version: HTTP {code}")
    for code, bad in ((ctx.req("GET", f"{D}/sandbox/{sid}/ports/0/preview-url")[:2]),
                      (ctx.req("GET", f"{D}/sandbox/{sid}/ports/70000/preview-url")[:2])):
        _typed(code, bad, {400, 422}, "preview-url for an impossible port")
    # network settings: block-all must actually block, and lift again
    probe = "python3 -c \"import socket;socket.create_connection(('1.1.1.1',443),3);print('OPEN')\" 2>/dev/null || echo BLOCKED"
    for m in MOUNTS:
        code, n, _ = ctx.req("GET", f"{m}/sandbox/{sid}/network-settings", timeout=60)
        if code != 200 or not isinstance(n, dict):
            raise Fail(f"network-settings GET via {m or '/'} -> HTTP {code}: {str(n)[:160]}")
    code, n, ms = ctx.req("POST", f"{D}/sandbox/{sid}/network-settings", {"networkBlockAll": True}, timeout=60)
    ctx.time("daytona_network_block", ms)
    if code != 200 or n.get("networkBlockAll") is not True:
        raise Fail(f"network-settings blockAll -> HTTP {code}, networkBlockAll={n.get('networkBlockAll') if isinstance(n, dict) else n}")
    out, _ = _dexec(ctx, sid, probe)
    if "BLOCKED" not in out.get("result", ""):
        raise Fail(f"networkBlockAll=true but the guest still reaches 1.1.1.1:443: {out}")
    code, n, _ = ctx.req("POST", f"/sandbox/{sid}/network-settings", {"networkBlockAll": False}, timeout=60)
    if code != 200 or n.get("networkBlockAll") is not False:
        raise Fail(f"network-settings unblock via / -> HTTP {code}: {str(n)[:200]}")
    out, _ = _dexec(ctx, sid, probe)
    if "OPEN" not in out.get("result", ""):
        ctx.note(f"after unblock the guest still cannot reach 1.1.1.1:443 ({out.get('result')!r}); template egress may be off")
    # metrics
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    then = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 600))
    for m in MOUNTS:
        code, mt, _ = ctx.req("GET", f"{m}/sandbox/{sid}/telemetry/metrics?from={then}&to={now}", timeout=60)
        names = {s.get("metricName") for s in (mt or {}).get("series", [])} if isinstance(mt, dict) else set()
        if code != 200 or "daytona.sandbox.cpu.limit" not in names:
            raise Fail(f"telemetry/metrics via {m or '/'} -> HTTP {code}: {str(mt)[:200]}")
    # delete through the root mount: gone everywhere, typed 404
    code, r, ms = ctx.req("DELETE", f"/sandbox/{sid}", timeout=120)
    ctx.time("daytona_delete", ms)
    if code != 200:
        raise Fail(f"DELETE /sandbox/{sid} -> HTTP {code}: {str(r)[:160]}")
    end = time.time() + 120
    while time.time() < end:
        code, g = _dget(ctx, sid, D)
        if code == 404 or (code == 200 and g.get("state") == "destroyed"):
            break
        time.sleep(1)
    else:
        raise Fail(f"deleted sandbox still readable after 120s: HTTP {code} {str(g)[:160]}")
    if code == 404:
        _typed(code, g, 404, "GET a deleted sandbox")


@check("compat.daytona_rest_lifecycle", "compat", cost="heavy", needs=("compat",))
def daytona_rest_lifecycle(ctx):
    """Daytona stop -> resize (stopped) -> start -> pause -> start, alternating mounts: the file
    written before survives every transition, the resize is visible in the guest (nproc), and
    each transition's user-felt latency is timed."""
    cpu, _, _ = ctx.t.shape
    b = _dcreate(ctx, mount="")
    sid = b["id"]
    blob = os.urandom(256 * 1024)
    _upload_raw(ctx, sid, "/root/giga-persist.bin", blob)
    want = hashlib.sha256(blob).hexdigest()

    def same(label, mount):
        _, got, _ = _download(ctx, sid, "/root/giga-persist.bin", mount=mount)
        if hashlib.sha256(got).hexdigest() != want:
            raise Fail(f"{label}: /root/giga-persist.bin changed ({len(got)} bytes)")

    def transition(op, mount, wait_for, body=None):
        t0 = clock()
        for _ in range(5):
            code, r, _ = ctx.req("POST", f"{mount}/sandbox/{sid}/{op}", body, timeout=240)
            if code != 409:
                break
            time.sleep(2)
        if code != 200 or not isinstance(r, dict) or r.get("id") != sid:
            raise Fail(f"{op} via {mount or '/'} -> HTTP {code}: {str(r)[:200]}")
        g = _dwait(ctx, sid, wait_for, timeout=600, mount=mount)
        ctx.time(f"daytona_{op}", (clock() - t0) * 1000)
        return g

    transition("stop", D, {"stopped"})
    code, r, _ = ctx.req("POST", f"/sandbox/{sid}/resize", {"cpu": cpu + 1}, timeout=120)
    if code != 200 or r.get("cpu") != cpu + 1:
        raise Fail(f"resize stopped sandbox cpu {cpu}->{cpu + 1} -> HTTP {code}: {str(r)[:200]}")
    transition("start", "", {"started"})
    same("stop -> resize -> start", "")
    out, _ = _dexec(ctx, sid, "nproc", mount="")
    if out.get("result", "").strip() != str(cpu + 1):
        raise Fail(f"resized to {cpu + 1} vCPU but the guest sees nproc={out.get('result')!r}")
    g = transition("pause", "", {"stopped", "paused", "archived"})
    ctx.metric("pause_maps_to_state", g.get("state"))
    transition("start", D, {"started"})
    same("pause -> start", D)
    code, r, _ = ctx.req("POST", f"{D}/sandbox/{sid}/start", timeout=120)
    if code not in (200, 409):
        raise Fail(f"start on a started sandbox -> HTTP {code} (wanted idempotent 200 or typed 409): {str(r)[:160]}")
    if code == 409:
        _typed(code, r, 409, "start on a started sandbox")


@check("compat.daytona_rest_fork_archive", "compat", cost="heavy", needs=("compat",))
def daytona_rest_fork_archive(ctx):
    """Daytona fork (both mounts' route) and archive -> start: the fork carries the parent's files and
    then diverges from it; the archived sandbox comes back with its files."""
    b = _dcreate(ctx)
    sid = b["id"]
    _upload_raw(ctx, sid, "/root/giga-parent.txt", b"parent-v1")
    t0 = clock()
    code, f, _ = ctx.req("POST", f"/sandbox/{sid}/fork", {}, timeout=300)
    if code != 200 or not isinstance(f, dict) or not f.get("id") or f["id"] == sid:
        raise Fail(f"fork -> HTTP {code}: {str(f)[:200]}")
    fid = f["id"]
    _reg(ctx, fid)
    _dwait(ctx, fid, {"started"}, timeout=600)
    ctx.time("daytona_fork_to_started", (clock() - t0) * 1000)
    _, got, _ = _download(ctx, fid, "/root/giga-parent.txt")
    if got != b"parent-v1":
        raise Fail(f"fork lacks the parent's file: {got[:60]!r}")
    _upload_raw(ctx, fid, "/root/giga-parent.txt", b"fork-v2", mount="")
    _, got, _ = _download(ctx, sid, "/root/giga-parent.txt")
    if got != b"parent-v1":
        raise Fail(f"a write in the fork changed the parent: {got[:60]!r}")
    code, r, _ = ctx.req("DELETE", f"{D}/sandbox/{fid}", timeout=120)
    if code != 200:
        raise Fail(f"DELETE fork -> HTTP {code}: {str(r)[:160]}")
    # archive: stop first (Daytona archives a stopped sandbox), then start brings the files back
    ctx.req("POST", f"{D}/sandbox/{sid}/stop", timeout=240)
    _dwait(ctx, sid, {"stopped"}, timeout=300)
    t0 = clock()
    for m in MOUNTS:
        code, r, _ = ctx.req("POST", f"{m}/sandbox/{sid}/archive", timeout=300)
        if m == D:
            if code != 200 or r.get("id") != sid:
                raise Fail(f"archive -> HTTP {code}: {str(r)[:200]}")
        elif code not in (200, 409):
            raise Fail(f"archive again via / -> HTTP {code} (wanted idempotent 200 or typed 409): {str(r)[:160]}")
    _dwait(ctx, sid, {"archived"}, timeout=900)
    ctx.time("daytona_archive", (clock() - t0) * 1000)
    t0 = clock()
    code, r, _ = ctx.req("POST", f"{D}/sandbox/{sid}/start", timeout=300)
    if code != 200:
        raise Fail(f"start an archived sandbox -> HTTP {code}: {str(r)[:200]}")
    _dwait(ctx, sid, {"started"}, timeout=900)
    ctx.time("daytona_start_from_archive", (clock() - t0) * 1000)
    _, got, _ = _download(ctx, sid, "/root/giga-parent.txt")
    if got != b"parent-v1":
        raise Fail(f"archive -> start lost the file: {got[:60]!r}")


def _toolbox_suite(ctx, sid, mount, base):
    tb = lambda rest: _tb(mount, sid, rest)  # noqa: E731
    p = lambda name: f"{base}/{name}"  # noqa: E731
    code, v, _ = ctx.req("GET", tb("/version"))
    if code != 200 or not isinstance(v, dict) or not v.get("version"):
        raise Fail(f"version via {mount or '/'} -> HTTP {code}: {str(v)[:160]}")
    for op in ("/user-home-dir", "/work-dir"):
        code, d, _ = ctx.req("GET", tb(op))
        if code != 200 or not str((d or {}).get("dir", "")).startswith("/"):
            raise Fail(f"{op} via {mount or '/'} -> HTTP {code}: {str(d)[:160]}")
    code, r, _ = ctx.req("POST", tb(f"/files/folder?path={_q(base)}&mode=755"))
    if code != 200:
        raise Fail(f"files/folder {base} -> HTTP {code}: {str(r)[:160]}")
    code, info, _ = ctx.req("GET", tb(f"/files/info?path={_q(base)}"))
    if code != 200 or info.get("isDir") is not True:
        raise Fail(f"files/info on the new folder -> HTTP {code}: {str(info)[:160]}")
    A, B, C, Dd = b"alpha NEEDLE\n", b"bravo\n", b"charlie\n", os.urandom(4096)
    ct, body = _multipart([("file", "a.txt", A)])
    code, r, ms = _raw(ctx, "POST", tb(f"/files/upload?path={_q(p('a.txt'))}"), data=body, headers={"Content-Type": ct})
    ctx.time("toolbox_upload_small", ms)
    if code != 200 or (gutil.jbody(r) or {}).get("path") != p("a.txt"):
        raise Fail(f"files/upload (multipart) -> HTTP {code}: {r[:160]!r}")
    _upload_raw(ctx, sid, p("b.txt"), B, mount=mount, op="upload-v2")
    ct, body = _multipart([("files[0].path", None, p("c.txt").encode()), ("files[0].file", "c.txt", C),
                           ("files[1].path", None, p("d.bin").encode()), ("files[1].file", "d.bin", Dd)])
    code, r, _ = _raw(ctx, "POST", tb("/files/bulk-upload"), data=body, headers={"Content-Type": ct})
    if code != 200:
        raise Fail(f"files/bulk-upload -> HTTP {code}: {r[:160]!r}")
    code, ls, ms = ctx.req("GET", tb(f"/files?path={_q(base)}"))
    ctx.time("toolbox_list", ms)
    names = {e.get("name"): e for e in ls} if code == 200 and isinstance(ls, list) else {}
    if not {"a.txt", "b.txt", "c.txt", "d.bin"} <= set(names):
        raise Fail(f"files list {base} -> HTTP {code}: {str(ls)[:200]}")
    if names["d.bin"].get("size") != len(Dd) or names["a.txt"].get("isDir") is not False:
        raise Fail(f"files list entry contract: {names['d.bin']} / {names['a.txt']}")
    for name, want in (("a.txt", A), ("b.txt", B), ("c.txt", C), ("d.bin", Dd)):
        _, got, _ = _download(ctx, sid, p(name), mount=mount)
        if got != want:
            raise Fail(f"download {name} != uploaded ({len(got)} vs {len(want)} bytes)")
    code, mp, _ = _raw(ctx, "POST", tb("/files/bulk-download"), data=json.dumps({"paths": [p("a.txt"), p("d.bin")]}).encode(),
                       headers={"Content-Type": "application/json"})
    if code != 200 or A not in mp or Dd not in mp or f'filename="{p("d.bin")}"'.encode() not in mp:
        raise Fail(f"files/bulk-download -> HTTP {code}, {len(mp)} bytes, parts missing")
    code, r, _ = ctx.req("POST", tb(f"/files/permissions?path={_q(p('a.txt'))}&mode=600"))
    code2, info, _ = ctx.req("GET", tb(f"/files/info?path={_q(p('a.txt'))}"))
    if code != 200 or info.get("permissions") != "600" or info.get("size") != len(A):
        raise Fail(f"files/permissions 600 -> HTTP {code}; info -> {code2} {str(info)[:160]}")
    code, fm, _ = ctx.req("GET", tb(f"/files/find?path={_q(base)}&pattern=NEEDLE"))
    if code != 200 or not isinstance(fm, list) or [m.get("file") for m in fm] != [p("a.txt")] or fm[0].get("line") != 1:
        raise Fail(f"files/find NEEDLE -> HTTP {code}: {str(fm)[:200]}")
    code, sf, _ = ctx.req("GET", tb(f"/files/search?path={_q(base)}&pattern=*.txt"))
    if code != 200 or set((sf or {}).get("files", [])) != {p("a.txt"), p("b.txt"), p("c.txt")}:
        raise Fail(f"files/search *.txt -> HTTP {code}: {str(sf)[:200]}")
    code, rp, _ = ctx.req("POST", tb("/files/replace"), {"files": [p("a.txt")], "pattern": "NEEDLE", "newValue": "PIN"})
    _, got, _ = _download(ctx, sid, p("a.txt"), mount=mount)
    if code != 200 or got != b"alpha PIN\n":
        raise Fail(f"files/replace -> HTTP {code} {str(rp)[:120]}; file now {got!r}")
    code, r, _ = ctx.req("POST", tb(f"/files/move?source={_q(p('a.txt'))}&destination={_q(p('a2.txt'))}"))
    if code != 200:
        raise Fail(f"files/move -> HTTP {code}: {str(r)[:160]}")
    code, gone, _ = ctx.req("GET", tb(f"/files/info?path={_q(p('a.txt'))}"))
    _typed(code, gone, 404, "files/info on the moved-away path")
    _, got, _ = _download(ctx, sid, p("a2.txt"), mount=mount)
    if got != b"alpha PIN\n":
        raise Fail(f"moved file content {got!r}")
    code, r, _ = ctx.req("DELETE", tb(f"/files?path={_q(p('b.txt'))}"))
    code2, gone, _ = ctx.req("GET", tb(f"/files/info?path={_q(p('b.txt'))}"))
    if code != 200:
        raise Fail(f"DELETE files b.txt -> HTTP {code}: {str(r)[:160]}")
    _typed(code2, gone, 404, "files/info after delete")
    # error contracts on the file surface
    code, b404, _ = _download(ctx, sid, p("nope.txt"), mount=mount, expect=None)
    _typed(code, gutil.jbody(b404), 404, "download of a missing file")
    ct, body = _multipart([("other", None, b"x")])
    code, r, _ = _raw(ctx, "POST", tb(f"/files/upload?path={_q(p('c.txt'))}"), data=body, headers={"Content-Type": ct})
    _typed(code, gutil.jbody(r), 400, "upload with no file part")
    _, got, _ = _download(ctx, sid, p("c.txt"), mount=mount)
    if got != C:
        raise Fail(f"a refused empty upload still changed c.txt to {got[:40]!r}")
    for bad in ({"paths": []}, {"paths": [p("c.txt")] * 65}, {"paths": [7]}):
        code, r, _ = ctx.req("POST", tb("/files/bulk-download"), bad)
        _typed(code, r, 400, f"bulk-download {str(bad)[:40]}")
    code, r, _ = ctx.req("POST", tb("/files/replace"), {"files": [], "pattern": "x"})
    _typed(code, r, 400, "replace with no files")
    code, r, _ = ctx.req("DELETE", tb(f"/files?path={_q(base)}&recursive=true"))
    code2, gone, _ = ctx.req("GET", tb(f"/files/info?path={_q(base)}"))
    if code != 200 or code2 != 404:
        raise Fail(f"recursive delete of {base} -> HTTP {code}; info after -> {code2}")
    # processes
    r, ms = _dexec(ctx, sid, "echo $X; pwd", mount=mount, env={"X": "y"}, cwd="/tmp")
    ctx.time("toolbox_execute", ms)
    if r.get("exitCode") != 0 or r.get("result") != "y\n/tmp\n":
        raise Fail(f"process/execute env+cwd: {r}")
    r, _ = _dexec(ctx, sid, "sh -c 'echo out; echo err >&2; exit 3'", mount=mount)
    if r.get("exitCode") != 3 or "out" not in r.get("result", "") or "err" not in r.get("result", ""):
        raise Fail(f"process/execute exit code / stderr: {r}")
    t0 = clock()
    code, r, _ = ctx.req("POST", tb("/process/execute"), {"command": "sleep 20", "timeout": 2}, timeout=60)
    took = clock() - t0
    if code >= 500 or took > 15 or (code == 200 and r.get("exitCode") == 0):
        raise Fail(f"execute timeout=2 of sleep 20: HTTP {code} after {took:.1f}s: {str(r)[:160]}")
    code, r, ms = ctx.req("POST", tb("/process/code-run"),
                          {"code": "import sys,os;print(sum(range(10)), sys.argv[1:], os.environ.get('K'))",
                           "language": "python", "argv": ["a1"], "envs": {"K": "v"}}, timeout=120)
    ctx.time("toolbox_code_run", ms)
    if code != 200 or r.get("exitCode") != 0 or r.get("result", "").strip() != "45 ['a1'] v":
        raise Fail(f"process/code-run python argv+envs -> HTTP {code}: {str(r)[:200]}")
    # ports
    port = 8123 if mount == D else 8124
    _dexec(ctx, sid, f"setsid python3 -m http.server {port} --bind 0.0.0.0 </dev/null >/dev/null 2>&1 & sleep 1", mount=mount)
    gutil.until(lambda: (ctx.req("GET", tb(f"/port/{port}/in-use"))[1] or {}).get("isInUse") is True, 20, 0.5,
                f"port/{port}/in-use true")
    code, pl, _ = ctx.req("GET", tb("/port"))
    if code != 200 or port not in (pl or {}).get("ports", []):
        raise Fail(f"port list lacks {port}: HTTP {code} {str(pl)[:160]}")
    code, r, _ = ctx.req("GET", tb(f"/port/{port + 100}/in-use"))
    if code != 200 or r.get("isInUse") is not False:
        raise Fail(f"port/{port + 100}/in-use (nothing listening) -> HTTP {code}: {r}")
    code, r, _ = ctx.req("GET", tb("/port/99999/in-use"))
    _typed(code, r, 400, "port/99999/in-use")
    code, sm, _ = ctx.req("GET", tb("/system/metrics"))
    if code != 200 or not isinstance(sm, dict) or not any(isinstance(v, (int, float)) for v in sm.values()):
        raise Fail(f"system/metrics -> HTTP {code}: {str(sm)[:160]}")


@check("compat.daytona_rest_toolbox", "compat", cost="heavy", needs=("compat",))
def daytona_rest_toolbox(ctx):
    """Every Daytona toolbox file/process/port/info operation, on BOTH mounts (/api/daytona/toolbox
    and /toolbox): multipart + raw + bulk upload, download + bulk-download byte-exact, list/info/
    permissions/find/search/replace/move/delete, execute (env, cwd, exit code, timeout), code-run
    (argv, envs), port in-use, system metrics; typed 4xx on every bad input, never 500."""
    sid = _dcreate(ctx)["id"]
    for m, base in ((D, "/tmp/giga-tb-d"), ("", "/tmp/giga-tb-r")):
        _toolbox_suite(ctx, sid, m, base)


@check("compat.daytona_rest_sessions", "compat", cost="heavy", needs=("compat",))
def daytona_rest_sessions(ctx):
    """Daytona process sessions on both mounts: create, list, get, sync exec with exit code, shell
    state carried between commands, async exec polled to its exit code, logs, delete -> typed 404."""
    sid = _dcreate(ctx)["id"]
    for m in MOUNTS:
        tb = lambda rest: _tb(m, sid, rest)  # noqa: E731
        s = f"giga-{uuid.uuid4().hex[:8]}"
        code, r, _ = ctx.req("POST", tb("/process/session"), {"sessionId": s})
        if code not in (200, 201):
            raise Fail(f"create session via {m or '/'} -> HTTP {code}: {str(r)[:220]}")
        code, ls, _ = ctx.req("GET", tb("/process/session"))
        if code != 200 or s not in {x.get("sessionId") for x in (ls or [])}:
            raise Fail(f"session list lacks {s}: HTTP {code} {str(ls)[:160]}")
        code, r, ms = ctx.req("POST", tb(f"/process/session/{s}/exec"), {"command": "export GV=kept; echo hi", "runAsync": False})
        ctx.time("session_exec", ms)
        if code != 200 or r.get("exitCode") != 0 or "hi" not in str(r.get("output", "")) or not r.get("cmdId"):
            raise Fail(f"session exec -> HTTP {code}: {str(r)[:200]}")
        code, r, _ = ctx.req("POST", tb(f"/process/session/{s}/exec"), {"command": "echo $GV", "runAsync": False})
        if "kept" not in str(r.get("output", "")):
            raise Fail(f"a session must keep shell state between commands: {str(r)[:200]}")
        code, r, _ = ctx.req("POST", tb(f"/process/session/{s}/exec"), {"command": "(exit 7)", "runAsync": False})
        if r.get("exitCode") != 7:
            raise Fail(f"session exit code 7 -> {str(r)[:160]}")
        code, r, _ = ctx.req("POST", tb(f"/process/session/{s}/exec"), {"command": "sleep 1; echo late", "runAsync": True})
        cid = (r or {}).get("cmdId")
        if code not in (200, 202) or not cid:
            raise Fail(f"async session exec -> HTTP {code}: {str(r)[:160]}")
        cmd = gutil.until(lambda: (lambda c: c if c.get("exitCode") is not None else None)(
            ctx.req("GET", tb(f"/process/session/{s}/command/{cid}"))[1] or {}), 30, 0.5, "async command exit code")
        if cmd.get("exitCode") != 0:
            raise Fail(f"async command: {cmd}")
        code, logs, _ = ctx.req("GET", tb(f"/process/session/{s}/command/{cid}/logs"), raw=True)
        if code != 200 or b"late" not in logs:
            raise Fail(f"command logs -> HTTP {code}: {logs[:160]!r}")
        code, g, _ = ctx.req("GET", tb(f"/process/session/{s}"))
        if code != 200 or g.get("sessionId") != s or len(g.get("commands") or []) < 4:
            raise Fail(f"get session -> HTTP {code}: {str(g)[:200]}")
        code, r, _ = ctx.req("DELETE", tb(f"/process/session/{s}"))
        if code not in (200, 204):
            raise Fail(f"delete session -> HTTP {code}: {str(r)[:160]}")
        code, g, _ = ctx.req("GET", tb(f"/process/session/{s}"))
        _typed(code, g, 404, "get a deleted session")
        code, g, _ = ctx.req("GET", tb(f"/process/session/{s}/command/nope"))
        _typed(code, g, 404, "command of an unknown session")


@check("compat.daytona_preview_token", "compat", cost="heavy", needs=("compat",))
def daytona_preview_token(ctx):
    """A Daytona user opens a private preview the way Daytona documents it: GET the bare preview url
    with header `x-daytona-preview-token: <token>`. The edge must treat that header like its own
    `x-pt-preview-token` (both past the auth gate, which a token-less request is not), and the url
    as returned must serve the page."""
    sid = _dcreate(ctx)["id"]
    _upload_raw(ctx, sid, "/root/index.html", b"giga-preview-ok")
    _dexec(ctx, sid, "cd /root && setsid python3 -m http.server 3000 --bind 0.0.0.0 </dev/null >/dev/null 2>&1 & " + gutil.sh_wait_port(3000))
    code, pv, _ = ctx.req("GET", f"{D}/sandbox/{sid}/ports/3000/preview-url")
    if code != 200 or not pv.get("url") or not pv.get("token"):
        raise Fail(f"preview-url -> HTTP {code}: {str(pv)[:160]}")
    url, tok = pv["url"], pv["token"]
    if not gutil.resolvable(url):
        raise Skip(f"preview host does not resolve from here: {url.split('?')[0]}")
    base = url.split("?")[0]
    get = lambda u, h: gutil.raw(ctx, "GET", u, absolute=True, auth=False, headers=h, timeout=20)  # noqa: E731
    none, native, vendor = get(base, {}), get(base, {"x-pt-preview-token": tok}), get(base, {"x-daytona-preview-token": tok})
    for k, v in (("no_token", none), ("x_pt_preview_token", native), ("x_daytona_preview_token", vendor)):
        ctx.metric(f"status_{k}", v[0])
    if native[0] == none[0]:
        raise Fail(f"cannot tell the gate apart: no token and x-pt-preview-token both answer HTTP {none[0]}")
    end, as_given = time.time() + 30, None
    t0 = clock()
    while time.time() < end:
        as_given = get(url, {})
        if as_given[0] == 200 and b"giga-preview-ok" in as_given[1]:
            ctx.time("preview_first_byte", (clock() - t0) * 1000)
            break
        time.sleep(1)
    if vendor[0] == none[0]:
        raise Fail(f"x-daytona-preview-token (Daytona's documented private-preview header) is refused like no token at all "
                   f"(HTTP {vendor[0]}; x-pt-preview-token with the same token -> {native[0]}): a migrated client that "
                   f"sends the header to the bare url never gets past the gate")
    if as_given[0] != 200:
        raise Fail(f"the preview url as returned does not serve the page: HTTP {as_given[0]} {as_given[1][:100]!r}")


@check("compat.daytona_toolbox_throughput", "compat", kind="perf", cost="heavy", needs=("compat",))
def daytona_toolbox_throughput(ctx):
    """User-felt file throughput through the Daytona toolbox: a 16 MB upload-v2, download and
    bulk-download, byte-exact (sha256), MB/s as metrics. Boundary: one write is capped by the host
    proxy (16773120 bytes on 2026-10-16); a 24 MB upload must be a typed 413 that leaves the
    existing file intact, never a 500 or a truncation."""
    sid = _dcreate(ctx)["id"]
    mb = 16
    blob = os.urandom(mb * 1000 * 1000)
    ms = _upload_raw(ctx, sid, "/root/giga-big.bin", blob)
    ctx.time("upload_16mb", ms)
    ctx.metric("upload_MBps", round(mb / (ms / 1000), 1))
    _, got, ms = _download(ctx, sid, "/root/giga-big.bin")
    ctx.time("download_16mb", ms)
    ctx.metric("download_MBps", round(mb / (ms / 1000), 1))
    if hashlib.sha256(got).digest() != hashlib.sha256(blob).digest():
        raise Fail(f"16 MB download differs from the upload ({len(got)} bytes)")
    code, mp, ms = _raw(ctx, "POST", _tb(D, sid, "/files/bulk-download"), timeout=300,
                        data=json.dumps({"paths": ["/root/giga-big.bin"]}).encode(), headers={"Content-Type": "application/json"})
    ctx.time("bulk_download_16mb", ms)
    if code != 200 or blob not in mp:
        raise Fail(f"bulk-download of 16 MB -> HTTP {code}, {len(mp)} bytes, payload not intact")
    code, r, _ = _raw(ctx, "POST", _tb(D, sid, f"/files/upload-v2?path={_q('/root/giga-big.bin')}"), timeout=300,
                      data=os.urandom(24 * 1000 * 1000), headers={"Content-Type": "application/octet-stream"})
    ctx.metric("upload_24mb_status", code)
    if code != 200:
        _typed(code, gutil.jbody(r), 413, "upload over the per-write cap")
        _, got, _ = _download(ctx, sid, "/root/giga-big.bin")
        if got != blob:
            raise Fail(f"a refused oversize upload changed the existing file ({len(got)} bytes)")


# ---------------------------------------------------------------- E2B REST, every operation

@check("compat.e2b_rest", "compat", cost="heavy", needs=("compat",))
def e2b_rest(ctx):
    """Every E2B control-plane operation: create (201, the SDK's required fields, envVars reach the
    guest), get (SandboxDetail fields non-null), list + v2 list + metadata filter, timeout,
    network get/set, pause -> paused, connect on a paused sandbox resumes it (E2B semantics),
    resume, files survive pause, kill -> typed 404."""
    t0 = clock()
    b, ms = _e2b_create(ctx, {"templateID": ctx.t.template, "timeout": 600, "envVars": {"GIGA_E": "e2"}})
    sid = b["sandboxID"]
    ctx.time("e2b_create_http", ms)
    for k in ("templateID", "clientID", "envdVersion", "envdAccessToken", "domain"):
        if k not in b:
            raise Fail(f"e2b create response lacks {k}: {sorted(b)}")
    g = _ewait(ctx, sid, {"running"})
    ctx.time("e2b_create_to_running", (clock() - t0) * 1000)
    for k in ("clientID", "cpuCount", "diskSizeMB", "endAt", "envdVersion", "memoryMB", "sandboxID", "startedAt", "state", "templateID"):
        if g.get(k) is None:
            raise Fail(f"e2b SandboxDetail.{k} is null/missing (the SDK requires it): {str(g)[:200]}")
    out, _, _ = ctx.exec(sid, "echo $GIGA_E")
    if out.strip() != "e2":
        raise Fail(f"e2b envVars did not reach the guest: {out!r}")
    md = urllib.parse.quote(f"giga_run={ctx.run_id}")
    for path in (f"{E}/sandboxes?metadata={md}", f"{E}/v2/sandboxes?metadata={md}&state=running"):
        code, ls, ms = ctx.req("GET", path, timeout=60)
        ctx.time("e2b_list", ms)
        if code != 200 or not isinstance(ls, list) or sid not in {x.get("sandboxID") for x in ls}:
            raise Fail(f"GET {path.split('?')[0]} -> HTTP {code}, {sid} missing: {str(ls)[:160]}")
    end0 = g.get("endAt")
    code, r, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/timeout", {"timeout": 1800})
    if code != 204:
        raise Fail(f"timeout -> HTTP {code}: {str(r)[:160]}")
    code, g2, _ = ctx.req("GET", f"{E}/sandboxes/{sid}")
    if g2.get("endAt") == end0:
        ctx.note(f"set_timeout 1800s did not move endAt ({end0})")
    code, n, _ = ctx.req("GET", f"{E}/sandboxes/{sid}/network")
    if code != 200 or not isinstance(n, dict):
        raise Fail(f"GET network -> HTTP {code}: {str(n)[:160]}")
    code, n, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/network", {})
    if code != 200 or not isinstance(n, dict):
        raise Fail(f"POST network {{}} (clear) -> HTTP {code}: {str(n)[:160]}")
    gutil.put_file(ctx, sid, "/root/giga-e2b.txt", b"before-pause")
    t0 = clock()
    code, r, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/pause", timeout=240)
    if code != 204:
        raise Fail(f"pause -> HTTP {code}: {str(r)[:160]}")
    _ewait(ctx, sid, {"paused"})
    ctx.time("e2b_pause", (clock() - t0) * 1000)
    # E2B: connect() on a paused sandbox resumes it — Sandbox.connect(id) is how the SDK
    # documents getting back to a paused sandbox.
    t0 = clock()
    code, c, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/connect", {"timeout": 600}, timeout=240)
    if code not in (200, 201) or c.get("sandboxID") != sid:
        raise Fail(f"connect -> HTTP {code}: {str(c)[:160]}")
    try:
        _ewait(ctx, sid, {"running"}, timeout=120)
        ctx.time("e2b_connect_resume", (clock() - t0) * 1000)
        connect_resumed = True
    except Fail:
        connect_resumed = False
    if not connect_resumed:
        code, r, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/resume", {"timeout": 600}, timeout=240)
    else:
        ctx.req("POST", f"{E}/sandboxes/{sid}/pause", timeout=240)
        _ewait(ctx, sid, {"paused"})
        t0 = clock()
        code, r, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/resume", {"timeout": 600}, timeout=240)
    if code not in (200, 201):
        raise Fail(f"resume -> HTTP {code}: {str(r)[:160]}")
    _ewait(ctx, sid, {"running"})
    ctx.time("e2b_resume", (clock() - t0) * 1000)
    _, got = gutil.get_file(ctx, sid, "/root/giga-e2b.txt")
    if got != b"before-pause":
        raise Fail(f"a file did not survive e2b pause -> resume: {got[:40]!r}")
    code, r, ms = ctx.req("DELETE", f"{E}/sandboxes/{sid}", timeout=120)
    ctx.time("e2b_kill", ms)
    if code != 204:
        raise Fail(f"kill -> HTTP {code}: {str(r)[:160]}")
    code, g, _ = ctx.req("GET", f"{E}/sandboxes/{sid}")
    if code != 404 or not (isinstance(g, dict) and g.get("code") == 404 and g.get("message")):
        raise Fail(f"GET a killed sandbox -> HTTP {code}: {str(g)[:160]} (wanted {{code: 404, message}})")
    if not connect_resumed:
        raise Fail("POST /sandboxes/{id}/connect on a PAUSED sandbox did not resume it (still paused after 120s): the "
                   "E2B SDK's Sandbox.connect(id) — its documented way back to a paused sandbox — leaves it paused")


def _e2b_safe(b):
    """An E2B answer with its envd/traffic credentials removed, for a Fail message."""
    if not isinstance(b, dict):
        return str(b)[:200]
    return str({k: ("<redacted>" if "token" in k.lower() else v) for k, v in b.items()})[:200]


@check("compat.e2b_v2_create_connect", "compat", cost="heavy", needs=("compat",))
def e2b_v2_create_connect(ctx):
    """The v2 paths the Python e2b SDK (>= 2.x) posts to. POST /api/e2b/v2/sandboxes makes a RUNNING
    sandbox (201 with every field Sandbox.create() reads; envVars reach the guest) that runs a
    command. POST /api/e2b/v2/sandboxes/{id}/connect on it answers 200 with the same id and fresh
    envd credentials; on a PAUSED one it answers 201 and the box runs again with its files
    (Sandbox.connect(id) is E2B's documented way back to a paused sandbox); for an unknown id it
    is a typed 404 {code: 404, message}. The envd token is never printed. Never on prod."""
    mutating(ctx)
    t0 = clock()
    b, ms = _e2b_create(ctx, {"templateID": ctx.t.template, "timeout": 600, "envVars": {"GIGA_E2": "v2"}},
                        path=f"{E}/v2/sandboxes")
    sid = b["sandboxID"]
    ctx.time("e2b_v2_create_http", ms)
    miss = [k for k in ("sandboxID", "templateID", "clientID", "envdVersion", "envdAccessToken", "domain") if k not in b]
    if miss:
        raise Fail(f"POST /v2/sandboxes response lacks {miss}: {_e2b_safe(b)}")
    g = _ewait(ctx, sid, {"running"}, timeout=60)
    ctx.time("e2b_v2_create_to_running", (clock() - t0) * 1000)
    out, _, _ = ctx.exec(sid, "echo $GIGA_E2; echo kept > /root/giga-e2b-v2.txt && sync && cat /root/giga-e2b-v2.txt")
    if out.split() != ["v2", "kept"]:
        raise Fail(f"a v2-created sandbox does not run a command with its envVars: stdout {out[:80]!r} (wanted 'v2', 'kept')")
    code, c, ms = ctx.req("POST", f"{E}/v2/sandboxes/{sid}/connect", {"timeout": 900}, timeout=120)
    ctx.time("e2b_v2_connect_running", ms)
    if code != 200 or not isinstance(c, dict) or c.get("sandboxID") != sid or not c.get("envdAccessToken"):
        raise Fail(f"POST /v2/sandboxes/{{id}}/connect on a RUNNING sandbox -> HTTP {code}: {_e2b_safe(c)} "
                   "(wanted 200, the same sandboxID and envd credentials)")
    g2 = _ewait(ctx, sid, {"running"}, timeout=30)
    if g2.get("endAt") == g.get("endAt"):
        ctx.note(f"connect {{timeout: 900}} did not move endAt ({g.get('endAt')})")
    code, r, _ = ctx.req("POST", f"{E}/sandboxes/{sid}/pause", timeout=240)
    if code != 204:
        raise Fail(f"pause -> HTTP {code}: {str(r)[:160]}")
    _ewait(ctx, sid, {"paused"})
    t0 = clock()
    code, c, ms = ctx.req("POST", f"{E}/v2/sandboxes/{sid}/connect", {"timeout": 600}, timeout=240)
    ctx.time("e2b_v2_connect_resume", ms)
    if code != 201 or not isinstance(c, dict) or c.get("sandboxID") != sid:
        raise Fail(f"POST /v2/sandboxes/{{id}}/connect on a PAUSED sandbox -> HTTP {code}: {_e2b_safe(c)} "
                   "(wanted 201 and the sandbox resumed: the Python SDK's Sandbox.connect(id) cannot get back to it)")
    _ewait(ctx, sid, {"running"}, timeout=60)
    ctx.time("e2b_v2_connect_to_running", (clock() - t0) * 1000)
    out, _, _ = ctx.exec(sid, "cat /root/giga-e2b-v2.txt")
    if out.strip() != "kept":
        raise Fail(f"after connect resumed it, the sandbox lost a file written before the pause: {out[:60]!r}")
    code, nb, _ = ctx.req("POST", f"{E}/v2/sandboxes/01zzzzzzzzzzzzzzzzzzzzzzzz/connect", {}, retry_503=False)
    if code != 404 or not (isinstance(nb, dict) and nb.get("code") == 404 and nb.get("message")):
        raise Fail(f"POST /v2/sandboxes/<unknown>/connect -> HTTP {code}: {str(nb)[:120]} (wanted {{code: 404, message}})")
    code, r, _ = ctx.req("DELETE", f"{E}/sandboxes/{sid}", timeout=120)
    if code != 204:
        raise Fail(f"kill a v2-created sandbox -> HTTP {code}: {str(r)[:160]}")


@check("compat.daytona_config", "compat", cost="light", needs=("compat",))
def daytona_config(ctx):
    """GET /api/daytona/config, which both Daytona SDKs read before Sandbox.getMetrics(): served with
    NO key (like Daytona's own) and the same with one (nothing tenant-specific in it), 200 with
    every field the Python client's DaytonaConfiguration model requires, typed as it validates
    them. proxyToolboxUrl is this API's own /api/daytona/toolbox as the caller reaches it (an
    http:// URL behind Cloudflare breaks every SDK process/fs call); defaultSnapshot is a template
    a create can name; maxAutoArchiveInterval is the native 365-day cap in minutes. A pure read."""
    code, body, _ = _raw(ctx, "GET", f"{D}/config", auth=False)
    cfg = gutil.jbody(body)
    if code == 404 and isinstance(cfg, dict) and cfg.get("code") == "not_found":
        raise Skip("Daytona compat is off on this target (flags.compat_daytona_enabled)")
    if code != 200 or not isinstance(cfg, dict):
        raise Fail(f"GET {D}/config without a key -> HTTP {code}: {body[:160]!r} (the SDKs' getMetrics() throws on it)")
    types = {"version": str, "oidc": dict, "linkedAccountsEnabled": bool, "announcements": dict, "proxyTemplateUrl": str,
             "proxyToolboxUrl": str, "defaultSnapshot": str, "dashboardUrl": str, "maxAutoArchiveInterval": int,
             "maintananceMode": bool, "environment": str}
    bad = [f"{k}: {type(cfg.get(k)).__name__}, wanted {t.__name__}" for k, t in types.items()
           if not isinstance(cfg.get(k), t) or (t is int and isinstance(cfg.get(k), bool))]
    bad += [f"oidc.{k} missing" for k in ("issuer", "clientId", "audience") if not isinstance((cfg.get("oidc") or {}).get(k), str)]
    if bad:
        raise Fail(f"GET {D}/config does not validate as DaytonaConfiguration: " + "; ".join(bad))
    want_tb = ctx.t.api.rstrip("/") + f"{D}/toolbox"
    if cfg["proxyToolboxUrl"] != want_tb:
        raise Fail(f"proxyToolboxUrl {cfg['proxyToolboxUrl']!r}, wanted {want_tb!r}: the SDK sends every toolbox call there")
    if cfg["maxAutoArchiveInterval"] != 365 * 1440:
        raise Fail(f"maxAutoArchiveInterval {cfg['maxAutoArchiveInterval']} min, wanted {365 * 1440} (the native 365-day cap)")
    if cfg["maintananceMode"]:
        ctx.note("the config says maintananceMode=true: the SDKs refuse to work against it")
    code2, body2, _ = _raw(ctx, "GET", f"{D}/config")
    if code2 != 200 or gutil.jbody(body2) != cfg:
        raise Fail(f"GET {D}/config with the org's key -> HTTP {code2}, differs from the keyless answer: "
                   "the deployment config carries something tenant-specific")
    if re.search(rb"pt_live_[A-Za-z0-9]|htok_[A-Za-z0-9]|sk_live_", body):
        raise Fail(f"GET {D}/config (public, no key) carries a credential-shaped value")
    tpl = cfg["defaultSnapshot"]
    code, ts, _ = ctx.req("GET", "/v1/templates")
    names = {t.get("name") for t in (ts if isinstance(ts, list) else (ts or {}).get("templates") or [])} if code == 200 else set()
    if tpl != "pt-base" and tpl not in names:  # pt-base is the always-accepted default alias (defaultTemplate.ts)
        raise Fail(f"defaultSnapshot {tpl!r} is neither the pt-base alias nor a template this org can list: "
                   "an SDK create that names no snapshot gets a 404")
    ctx.metric("environment", cfg["environment"])


# ---------------------------------------------------------------- contracts across surfaces

@check("compat.errors", "compat", cost="light", needs=("compat",))
def compat_errors(ctx):
    """Error contracts with no sandbox: no/bad key -> 401; every id-taking Daytona sandbox and toolbox
    route (both mounts) and every E2B route answers a TYPED 404 for an unknown id, never 500;
    documented gaps (buildInfo, volumes, labels PUT, unknown vendor routes) answer typed 501;
    an unknown template is a typed 4xx, not a 500."""
    problems = []
    for path in (f"{D}/sandbox", "/sandbox", f"{E}/sandboxes", f"{E}/v2/sandboxes"):
        for hdr in ({}, {"Authorization": "Bearer pt_live_giga_not_a_key"}):
            code, body, _ = _raw(ctx, "GET", path, headers=hdr, auth=False)
            if code != 401:
                problems.append(f"GET {path} with {'a bogus' if hdr else 'no'} key -> HTTP {code}")
        code, ls, _ = ctx.req("GET", path + "?limit=1", retry_503=False)
        items = ls.get("items") if isinstance(ls, dict) else ls
        if code != 200 or not isinstance(items, list):
            problems.append(f"GET {path} (list) -> HTTP {code}: {str(ls)[:100]}")
    bogus = "01zzzzzzzzzzzzzzzzzzzzzzzz"
    for m in MOUNTS:
        for method, rest, body in (("GET", "", None), ("DELETE", "", None), ("POST", "/start", None), ("POST", "/stop", None),
                                   ("POST", "/pause", None), ("POST", "/archive", None), ("POST", "/fork", {}),
                                   ("POST", "/resize", {"cpu": 2}), ("POST", "/autostop/10", None),
                                   ("POST", "/autoarchive/1440", None), ("POST", "/autodelete/1440", None),
                                   ("GET", "/ports/3000/preview-url", None), ("GET", "/toolbox-proxy-url", None),
                                   ("GET", "/network-settings", None), ("POST", "/network-settings", {"networkBlockAll": True}),
                                   ("GET", "/telemetry/metrics", None)):
            code, b, _ = ctx.req(method, f"{m}/sandbox/{bogus}{rest}", body, retry_503=False)
            _typed(code, b, 404, f"{method} {m}/sandbox/<unknown>{rest}", problems)
        for method, rest in (("GET", "/version"), ("GET", "/files?path=/"), ("GET", "/files/download?path=/etc/hostname"),
                             ("POST", "/process/execute"), ("GET", "/port"), ("GET", "/system/metrics"),
                             ("GET", "/process/session"), ("GET", "/user-home-dir")):
            code, b, _ = ctx.req(method, _tb(m, bogus, rest), {"command": "true"} if method == "POST" else None, retry_503=False)
            _typed(code, b, 404, f"{method} {m}/toolbox/<unknown>{rest.split('?')[0]}", problems)
    for method, rest, body in (("GET", "", None), ("DELETE", "", None), ("POST", "/pause", None), ("POST", "/resume", {}),
                               ("POST", "/connect", {}), ("POST", "/timeout", {"timeout": 60}), ("GET", "/network", None)):
        code, b, _ = ctx.req(method, f"{E}/sandboxes/{bogus}{rest}", body, retry_503=False)
        if code != 404 or not (isinstance(b, dict) and b.get("code") == 404 and b.get("message")):
            problems.append(f"{method} {E}/sandboxes/<unknown>{rest} -> HTTP {code}: {str(b)[:100]} (wanted {{code: 404, message}})")
    for body, what in (({"snapshot": ctx.t.template, "buildInfo": {"dockerfileContent": "FROM alpine"}}, "create buildInfo"),
                       ({"snapshot": ctx.t.template, "volumes": [{"volumeId": "v", "mountPath": "/v"}]}, "create volumes")):
        code, b, _ = ctx.req("POST", f"{D}/sandbox", body, retry_503=False)
        if code == 200 and isinstance(b, dict) and b.get("id"):
            _reg(ctx, b["id"])
        _typed(code, b, 501, what, problems)
        if isinstance(b, dict) and b.get("code") != "not_implemented":
            problems.append(f"{what}: code {b.get('code')!r}, wanted 'not_implemented'")
    code, b, _ = ctx.req("PUT", f"{D}/sandbox/{bogus}/labels", {"labels": {"a": "b"}}, retry_503=False)
    _typed(code, b, 501, "PUT labels (documented gap)", problems)
    code, b, _ = ctx.req("GET", f"{D}/volumes", retry_503=False)
    if code != 404 or not (isinstance(b, dict) and b.get("code")):  # docs/sdk/daytona.md: unhosted services answer 404
        problems.append(f"GET {D}/volumes (not hosted, documented 404) -> HTTP {code}: {str(b)[:100]}")
    nope = f"giga-no-such-template-{uuid.uuid4().hex[:6]}"
    code, b, _ = ctx.req("POST", f"{D}/sandbox", {"snapshot": nope}, retry_503=False)
    if code == 200 and isinstance(b, dict) and b.get("id"):
        _reg(ctx, b["id"])
    _typed(code, b, {400, 404, 422}, "daytona create from an unknown snapshot", problems)
    code, b, _ = ctx.req("POST", f"{E}/sandboxes", {"templateID": nope}, retry_503=False)
    if code == 201 and isinstance(b, dict) and b.get("sandboxID"):
        _reg(ctx, b["sandboxID"])
    if code not in (400, 404, 422) or not (isinstance(b, dict) and b.get("message")):
        problems.append(f"e2b create from an unknown template -> HTTP {code}: {str(b)[:120]}")
    if problems:
        raise Fail(f"{len(problems)} error-contract breaks: " + " | ".join(problems[:12]))


@check("compat.native_parity", "compat", cost="heavy", needs=("compat",))
def native_parity(ctx):
    """One sandbox, three surfaces: a native create is the same sandbox through Daytona and E2B
    (id, shape, template, state mapping); a native file write reads back byte-exact through the
    Daytona toolbox and vice versa; exec output agrees; a native stop reads as Daytona `stopped`
    and E2B `paused`; an E2B kill makes the native GET 404."""
    cpu, ram, disk = ctx.t.shape
    sid, _ = ctx.create(metadata={"team": "giga"})
    code, d = _dget(ctx, sid)
    code2, e, _ = ctx.req("GET", f"{E}/sandboxes/{sid}")
    if code != 200 or code2 != 200:
        raise Fail(f"native sandbox not visible: daytona HTTP {code}, e2b HTTP {code2}")
    cid = sid[4:].lower() if sid.startswith("sbx_") else sid  # compat ids are the lowercase ULID
    want_d = {"id": cid, "state": "started", "cpu": cpu, "memory": max(1, ram // 1024), "snapshot": ctx.t.template}
    got_d = {k: d.get(k) for k in want_d}
    want_e = {"sandboxID": cid, "state": "running", "cpuCount": cpu, "memoryMB": ram, "templateID": ctx.t.template}
    got_e = {k: e.get(k) for k in want_e}
    if got_d != want_d or got_e != want_e:
        raise Fail(f"surfaces disagree: daytona {got_d} (want {want_d}); e2b {got_e} (want {want_e})")
    blob = os.urandom(64 * 1024)
    gutil.put_file(ctx, sid, "/root/native.bin", blob)
    _, got, _ = _download(ctx, sid, "/root/native.bin")
    if got != blob:
        raise Fail("native write -> daytona download differs")
    _upload_raw(ctx, sid, "/root/compat.bin", blob[::-1])
    _, got = gutil.get_file(ctx, sid, "/root/compat.bin")
    if got != blob[::-1]:
        raise Fail("daytona upload -> native read differs")
    cmd = "uname -r; id -u; cat /etc/hostname"
    nat, _, _ = ctx.exec(sid, cmd)
    day, _ = _dexec(ctx, sid, cmd)
    if nat != day.get("result"):
        raise Fail(f"exec disagrees: native {nat!r} vs daytona {day.get('result')!r}")
    gutil.stop(ctx, sid)
    code, d = _dget(ctx, sid)
    code2, e, _ = ctx.req("GET", f"{E}/sandboxes/{sid}")
    if d.get("state") != "stopped" or e.get("state") != "paused":
        raise Fail(f"native stopped reads as daytona {d.get('state')!r} / e2b {e.get('state')!r} (want stopped / paused)")
    code, r, _ = ctx.req("DELETE", f"{E}/sandboxes/{sid}", timeout=120)
    if code != 204:
        raise Fail(f"e2b kill of a native sandbox -> HTTP {code}: {str(r)[:160]}")
    gutil.until(lambda: ctx.req("GET", f"/v1/sandboxes/{sid}")[0] == 404 or gutil.state_of(ctx, sid) == "deleted",
                60, 1.0, "native GET 404 after e2b kill")


@check("compat.metadata_roundtrip", "compat", cost="heavy", needs=("compat",))
def metadata_roundtrip(ctx):
    """What a user puts in comes back, and only that: labels set at Daytona create read back as
    exactly those labels, and the same sandbox's E2B `metadata` is exactly the user's
    Dict[str, str] (both SDKs type it so). Platform bookkeeping must not leak into either."""
    mine = {"giga_run": ctx.run_id, "team": "giga"}
    sid = _dcreate(ctx, labels=mine)["id"]
    _dexec(ctx, sid, "true")
    time.sleep(3)
    _, d = _dget(ctx, sid)
    code, e, _ = ctx.req("GET", f"{E}/sandboxes/{sid}")
    labels, meta = d.get("labels") or {}, (e or {}).get("metadata") or {}
    extra_l = sorted(set(labels) - set(mine))
    extra_m = sorted(set(meta) - set(mine))
    nonstr = sorted(k for k, v in meta.items() if not isinstance(v, str))
    ctx.metric("leaked_label_keys", extra_l)
    ctx.metric("leaked_metadata_keys", extra_m)
    if any(labels.get(k) != v for k, v in mine.items()) or any(meta.get(k) != v for k, v in mine.items()):
        raise Fail(f"user labels/metadata not returned: labels={str(labels)[:160]} metadata={str(meta)[:160]}")
    if extra_l or extra_m or nonstr:
        raise Fail(f"platform keys leak into user data: daytona labels +{extra_l}; e2b metadata +{extra_m}; "
                   f"non-string e2b metadata values {nonstr}")


# Serial (2026-11-17): our own CLI, Python and TS SDKs and MCP each run a core flow, and every write they make
# shares the lane org's write limiter (20/s sustained) with the parallel heavy tier. It failed on 429 twice in
# eight lane runs ("pt sandbox exec: 429 too many write requests", #3305) and once in a release gate after the
# SDK's own retries ("py sdk exec (threw): RateLimitError", gate 0db05addb). Alone it takes ~4 s.
@check("compat.own_clients_core_flow", "compat", cost="heavy", needs=("compat",), serial=True)
def own_clients_core_flow(ctx):
    """Our published clients drive the core flow on ONE sandbox and agree with the compat surface:
    platinum-sdk (Python) creates + execs + writes a file; @platinum-dev/sdk (TS, the documented
    `url` option) execs + reads it; `pt sandbox get/exec` sees it; `pt mcp start` lists tools and
    runs exec over stdio; the Daytona toolbox reads the same bytes. Any missing client Skips."""
    _need_py_pkg("platinum")
    _need_bun_pkg("@platinum-dev/sdk")
    env = _sdk_env(ctx, PT_API_URL=ctx.t.api, PT_TOKEN=ctx.t.key)
    rc, out, err = _run_flow(ctx, "--own-py-flow", env, timeout=600)
    rows = _rows(out)
    sid = next((ln.split()[1] for ln in out.splitlines() if ln.startswith("SANDBOX ")), None)
    if not sid:
        _judge_rows(ctx, rows, rc, out, err, "platinum_py")
    ts = os.path.join(SDK_DIR, "giga_own_ts.mjs")
    with open(ts, "w") as f:
        f.write(_OWN_TS)
    r = subprocess.run(["bun", ts], capture_output=True, text=True, timeout=300, cwd=SDK_DIR, env={**env, "PT_SANDBOX": sid})
    rows += _rows(r.stdout)
    pt = os.path.join(SDK_DIR, "node_modules", ".bin", "pt")
    if os.path.exists(pt):
        for args, want in ((["sandbox", "get", sid, "-o", "json"], sid), (["sandbox", "exec", sid, "echo cli-$((40+2))"], "cli-42")):
            t0 = clock()
            c = subprocess.run(["bun", pt, *args, "--no-input"], capture_output=True, text=True, timeout=120, env=env, cwd=SDK_DIR)
            ctx.time(f"pt_{args[1]}", (clock() - t0) * 1000)
            ok = c.returncode == 0 and want in c.stdout
            rows.append(("PASS" if ok else "FAIL", f"pt {' '.join(args[:2])}", "" if ok else f"rc={c.returncode} {(c.stderr or c.stdout)[-200:]}"))
        rows.append(_mcp_exec(ctx, pt, env, sid))
    else:
        rows.append(("SKIP", "pt cli", f"no pt under {SDK_DIR}"))
    _, got, _ = _download(ctx, sid, "/root/own-sdk.txt")
    rows.append(("PASS" if got == b"own-sdk-py" else "FAIL", "daytona toolbox reads the SDK's file", repr(got[:40])))
    _judge_rows(ctx, rows, rc, out + "\n" + r.stdout, err + r.stderr, "own")


def _mcp_exec(ctx, pt, env, sid):
    """JSON-RPC over `pt mcp start` stdio: initialize, tools/list, tools/call exec."""
    p = subprocess.Popen(["bun", pt, "mcp", "start", "--no-input"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, env={**env, "PT_MCP_SANDBOX": sid}, cwd=SDK_DIR)
    try:
        def call(i, method, params):
            p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params}) + "\n")
            p.stdin.flush()
            end = time.time() + 90
            while time.time() < end:
                line = p.stdout.readline()
                if not line:
                    break
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if msg.get("id") == i:
                    return msg
            raise RuntimeError(f"no reply to {method}")
        t0 = clock()
        call(1, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "giga", "version": "1"}})
        p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        p.stdin.flush()
        tools = call(2, "tools/list", {}).get("result", {}).get("tools", [])
        ctx.time("mcp_init_and_list", (clock() - t0) * 1000)
        ex = next((t for t in tools if t.get("name") in ("run_command", "exec", "sandbox_exec")), None)
        if not ex:
            return ("FAIL", "pt mcp tools/list has exec", str([t.get("name") for t in tools])[:200])
        props = set((ex.get("inputSchema") or {}).get("properties", {}))
        arg = next((k for k in ("command", "cmd") if k in props), "command")
        args = {arg: "echo mcp-$((40+2))"}
        for k in ("sandbox_id", "sandboxId", "id"):
            if k in props:
                args[k] = sid
        t0 = clock()
        res = call(3, "tools/call", {"name": ex["name"], "arguments": args})
        ctx.time("mcp_exec", (clock() - t0) * 1000)
        text = json.dumps(res.get("result", res))
        return ("PASS" if "mcp-42" in text else "FAIL", "pt mcp exec", "" if "mcp-42" in text else text[:200])
    except Exception as e:  # noqa: BLE001
        return ("FAIL", "pt mcp", f"{type(e).__name__}: {e} {p.stderr.read()[-200:] if p.poll() is not None else ''}")
    finally:
        p.kill()


_OWN_TS = r"""
import { Platinum } from '@platinum-dev/sdk';
const api = process.env.PT_API_URL, sid = process.env.PT_SANDBOX;
const rec = (op, ok, d = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${op}${d ? '  — ' + d : ''}`);
const seen = new Set();
const client = new Platinum({ url: api, token: process.env.PT_TOKEN,
  fetch: (u, i) => { seen.add(new URL(String(u)).origin); return fetch(u, i); } });
try {
  const t0 = performance.now();
  const sbx = client.sandboxes.connect ? await client.sandboxes.connect(sid) : await client.sandboxes.get(sid);
  console.log(`TIME ts_connect ${(performance.now() - t0).toFixed(1)}`);
  rec('ts sdk documented {url} option targets this API', [...seen].every((o) => o === api), [...seen].join(','));
  const r = await sbx.exec(['sh', '-c', 'echo ts-$((40+2))']);
  rec('ts sdk exec', String(r.stdout).trim() === 'ts-42', JSON.stringify(r).slice(0, 160));
  const buf = await sbx.files.read('/root/own-sdk.txt');
  rec('ts sdk reads the py sdk file', new TextDecoder().decode(buf) === 'own-sdk-py');
} catch (e) { rec('ts sdk (threw)', false, String(e?.message ?? e).slice(0, 200)); }
"""


# ---------------------------------------------------------------- flows run inside the SDK venv

def _p(op, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  {op}" + (f"  — {str(detail)[:300]}" if detail else ""), flush=True)


def _step(op, fn):
    try:
        res = fn()
        ok, detail = res if isinstance(res, tuple) else (bool(res), "")
        _p(op, ok, detail)
        return ok
    except Exception as e:  # noqa: BLE001
        _p(f"{op} (threw)", False, f"{type(e).__name__}: {e}")
        return False


def _timed(name, fn):
    t0 = clock()
    r = fn()
    print(f"TIME {name} {(clock() - t0) * 1000:.1f}", flush=True)
    return r


def _tags():
    return {"giga_run": os.environ.get("GIGA_RUN", ""), "giga_nonce": os.environ.get("GIGA_NONCE", "")}


def _flow_daytona_py():
    from daytona import CreateSandboxFromSnapshotParams, Daytona, DaytonaError
    d = Daytona()  # DAYTONA_API_KEY + DAYTONA_API_URL from the environment, as docs/sdk/daytona.md
    sb = _timed("create", lambda: d.create(CreateSandboxFromSnapshotParams(
        snapshot=os.environ["PT_TEMPLATE"], labels=_tags(), env_vars={"GV": "py"}),
        timeout=300))
    print(f"SANDBOX {sb.id}", flush=True)
    _p("daytona.create", bool(sb.id), sb.id)
    try:
        _step("daytona.get", lambda: d.get(sb.id).id == sb.id)

        def listed():
            try:
                from daytona import ListSandboxesQuery
                res = d.list(ListSandboxesQuery(labels={"giga_nonce": os.environ.get("GIGA_NONCE", "")}))
            except (ImportError, TypeError):
                res = d.list()
            items = list(getattr(res, "items", res))
            return sb.id in {s.id for s in items}, f"{len(items)} items"
        _step("daytona.list labels filter", listed)

        def ex():
            r = _timed("exec", lambda: sb.process.exec("echo $GV; echo err >&2", cwd="/tmp"))
            return r.exit_code == 0 and r.result.split() == ["py", "err"], repr(r.result)
        _step("process.exec env + stderr", ex)
        _step("process.exec exit code", lambda: (lambda r: (r.exit_code == 5, r.exit_code))(sb.process.exec("sh -c 'exit 5'")))

        def code_run():
            r = sb.process.code_run("print(6*7)")
            return r.exit_code == 0 and r.result.strip() == "42", repr(r.result)
        _step("process.code_run python", code_run)
        blob = os.urandom(1 << 20)
        _step("fs.create_folder", lambda: sb.fs.create_folder("/tmp/gpy", "755") is None or True)
        _step("fs.upload_file 1 MiB", lambda: _timed("upload_1m", lambda: sb.fs.upload_file(blob, "/tmp/gpy/b.bin")) is None or True)
        _step("fs.download_file byte-exact", lambda: _timed("download_1m", lambda: sb.fs.download_file("/tmp/gpy/b.bin")) == blob)
        _step("fs.upload_file text", lambda: sb.fs.upload_file(b"hello NEEDLE\n", "/tmp/gpy/t.txt") is None or True)

        def listing():
            names = {f.name for f in sb.fs.list_files("/tmp/gpy")}
            return {"b.bin", "t.txt"} <= names, sorted(names)
        _step("fs.list_files", listing)
        _step("fs.get_file_info", lambda: (lambda i: (i.size == len(blob) and not i.is_dir, f"{i.size} {i.is_dir}"))(
            sb.fs.get_file_info("/tmp/gpy/b.bin")))
        _step("fs.find_files (content)", lambda: (lambda m: ([x.file for x in m] == ["/tmp/gpy/t.txt"], [x.file for x in m]))(
            sb.fs.find_files("/tmp/gpy", "NEEDLE")))
        _step("fs.search_files (glob)", lambda: (lambda r: ("/tmp/gpy/t.txt" in r.files, r.files))(sb.fs.search_files("/tmp/gpy", "*.txt")))

        def replace():
            sb.fs.replace_in_files(["/tmp/gpy/t.txt"], "NEEDLE", "PIN")
            got = sb.fs.download_file("/tmp/gpy/t.txt")
            return got == b"hello PIN\n", got
        _step("fs.replace_in_files", replace)

        def move():
            sb.fs.move_files("/tmp/gpy/t.txt", "/tmp/gpy/t2.txt")
            return sb.fs.download_file("/tmp/gpy/t2.txt") == b"hello PIN\n"
        _step("fs.move_files", move)

        def perms():
            sb.fs.set_file_permissions("/tmp/gpy/t2.txt", mode="600")
            i = sb.fs.get_file_info("/tmp/gpy/t2.txt")
            return str(getattr(i, "permissions", "")) == "600", getattr(i, "permissions", None)
        _step("fs.set_file_permissions", perms)

        def delete():
            sb.fs.delete_file("/tmp/gpy/t2.txt")
            try:
                sb.fs.get_file_info("/tmp/gpy/t2.txt")
                return False, "still there"
            except DaytonaError as e:
                return True, f"{type(e).__name__}"
        _step("fs.delete_file then get_file_info raises", delete)
        _step("preview link", lambda: (lambda p: (p.url.startswith("https://") and bool(p.token), p.url[:80]))(sb.get_preview_link(3000)))
        _step("set_autostop_interval", lambda: (sb.set_autostop_interval(30), sb.refresh_data(), sb.auto_stop_interval == 30)[-1])
        _step("set_auto_archive_interval", lambda: sb.set_auto_archive_interval(2880) is None or True)
        _step("set_auto_delete_interval", lambda: sb.set_auto_delete_interval(1440) is None or True)
        _step("get_user_home_dir", lambda: str(sb.get_user_home_dir()).startswith("/"))
        _step("get_work_dir", lambda: str(sb.get_work_dir()).startswith("/"))

        def sessions():
            sb.process.create_session("gpy")
            from daytona import SessionExecuteRequest
            r = sb.process.execute_session_command("gpy", SessionExecuteRequest(command="echo s-ok", run_async=False))
            sb.process.delete_session("gpy")
            return r.exit_code == 0 and "s-ok" in str(r.output or r.stdout or ""), repr(r)[:160]
        _step("process sessions", sessions)

        def labels_gap():
            try:
                sb.set_labels({"a": "b"})
                return False, "set_labels succeeded (documented 501 gap)"
            except DaytonaError as e:
                return "not" in str(e).lower(), str(e)[:120]
        _step("GAP set_labels -> 501", labels_gap)

        def persist():
            _timed("stop", lambda: sb.stop(timeout=300))
            st = str(sb.state)
            _timed("start", lambda: sb.start(timeout=300))
            return sb.fs.download_file("/tmp/gpy/b.bin") == blob, f"state after stop={st}"
        _step("stop -> start keeps files", persist)
    finally:
        try:
            _timed("delete", lambda: sb.delete())
            try:
                d.get(sb.id)
                gone = str(d.get(sb.id).state) in ("destroyed", "destroying", "SandboxState.DESTROYED", "SandboxState.DESTROYING")
            except DaytonaError:
                gone = True
            _p("delete -> get raises/destroyed", gone)
        except Exception as e:  # noqa: BLE001
            _p("delete (threw)", False, f"{type(e).__name__}: {e}")


def _flow_e2b_py():
    from e2b import Sandbox
    sb = _timed("create", lambda: Sandbox.create(template=os.environ["PT_TEMPLATE"], timeout=600, metadata=_tags()))
    sid = sb.sandbox_id
    print(f"SANDBOX {sid}", flush=True)
    _p("Sandbox.create", bool(sid), sid)
    try:
        _step("get_info", lambda: (lambda i: (i.sandbox_id == sid and i.template_id == os.environ["PT_TEMPLATE"], str(i)[:160]))(
            Sandbox.get_info(sid)))

        def listed():
            try:
                from e2b import SandboxQuery
                pager = Sandbox.list(query=SandboxQuery(metadata={"giga_run": os.environ.get("GIGA_RUN", "")}))
                items = pager.next_items() if hasattr(pager, "next_items") else pager
            except ImportError:
                items = Sandbox.list()
            return sid in {s.sandbox_id for s in items}, f"{len(items)} items"
        _step("Sandbox.list metadata filter", listed)
        _step("set_timeout", lambda: sb.set_timeout(900) is None or True)
        pause = getattr(sb, "pause", None) or getattr(sb, "beta_pause")
        _step("pause", lambda: _timed("pause", pause) is not None or True)
        _step("get_info after pause is paused", lambda: (lambda i: (str(i.state).lower().endswith("paused"), str(i.state)))(
            Sandbox.get_info(sid)))

        def resume():
            _timed("connect_resume", lambda: Sandbox.connect(sid, timeout=600))
            for _ in range(60):
                st = str(Sandbox.get_info(sid).state).lower()
                if st.endswith("running"):
                    return True, st
                time.sleep(1)
            return False, f"still {st} 60s after Sandbox.connect"
        _step("Sandbox.connect resumes a paused sandbox", resume)
        dom = getattr(sb, "sandbox_domain", None) or getattr(getattr(sb, "connection_config", None), "domain", None)
        if os.environ.get("E2B_DOMAIN") or (dom and dom != "e2b.app"):
            _step("commands.run", lambda: (lambda r: (r.stdout.strip() == "hi", r.stdout))(sb.commands.run("echo hi")))
            _step("files write/read", lambda: (sb.files.write("/tmp/e.txt", "x"), sb.files.read("/tmp/e.txt") == "x")[-1])
        else:
            print(f"SKIP  envd (commands, files)  — no E2B domain on this target (SDK domain={dom!r})", flush=True)
    finally:
        try:
            _timed("kill", lambda: Sandbox.kill(sid))
            try:
                Sandbox.get_info(sid)
                _p("kill -> get_info raises", False, "still readable")
            except Exception as e:  # noqa: BLE001
                _p("kill -> get_info raises", "notfound" in type(e).__name__.lower() or "404" in str(e), type(e).__name__)
        except Exception as e:  # noqa: BLE001
            _p("kill (threw)", False, f"{type(e).__name__}: {e}")


def _flow_own_py():
    from platinum import Platinum
    c = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
    sbx = _timed("py_create", lambda: c.sandboxes.create(template=os.environ["PT_TEMPLATE"], wait_for_running=True,
                                                         metadata=_tags()))
    print(f"SANDBOX {sbx.id}", flush=True)
    _step("py sdk exec", lambda: (lambda r: (r.stdout.strip() == "py-42", r.stdout))(sbx.exec(["sh", "-c", "echo py-$((40+2))"])))
    _step("py sdk files write/read", lambda: (sbx.files.write("/root/own-sdk.txt", "own-sdk-py"),
                                              sbx.files.read("/root/own-sdk.txt") == b"own-sdk-py")[-1])


if __name__ == "__main__":
    flows = {"--daytona-py-flow": _flow_daytona_py, "--e2b-py-flow": _flow_e2b_py, "--own-py-flow": _flow_own_py}
    flows[sys.argv[1]]()
