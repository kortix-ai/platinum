"""The user journey, end to end on ONE sandbox (plus its fork), every step timed.

This is what prod's hourly synthetic runs (run.sh prod-journey): the path a real user's
code walks, measured from outside through the public API and the edge, with the same
evidence rules as the rest of the catalog: a step that returns the wrong bytes, a
resumed machine whose RAM changed, or a preview that serves someone else's page is a
FAIL, not a slow sample.

  create -> first exec -> exec streams/exit code -> files (mkdir, write, read, list, stat,
  1 MiB binary, move, delete) -> managed process on a PTY (stdin, output, exit) -> guest
  egress -> expose a port, fetch it through the edge, unexpose -> stop -> resume (RAM,
  process, clock, disk kept) -> fork (inherits, then diverges) -> delete both

Each step's wall time lands as a timing `journey_<step>`; the prod time series and the
panel read them. 2 sandboxes per run.
"""
from __future__ import annotations

import contextlib
import hashlib
import os
import time

import gutil as g
from checks_deep_files import _http, _j
from checks_startkind import arm_state, first_exec, stop, timed_start, verify_same_machine
from core import Fail, check, clock


@contextlib.contextmanager
def _step(ctx, name):
    t0 = clock()
    try:
        yield
    except Fail as e:
        raise type(e)(f"step {name}: {e}") from e
    ctx.time(f"journey_{name}", (clock() - t0) * 1000)


def _gone(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    return code == 404 or (code == 200 and isinstance(b, dict) and b.get("state") in ("deleted", "deleting"))


@check("journey.user_path", "journey", cost="light")
def user_path(ctx):
    """create, exec, files (incl. move), PTY process, egress, expose through the edge, stop/resume
    (RAM, process, clock, disk kept), fork, delete: one sandbox and its fork, every step timed."""
    marker = f"giga-journey-{ctx.run_id}"
    d = "/root/journey"

    t0 = clock()
    sid, api_ms = ctx.create()
    first_exec(ctx, sid)
    ctx.time("journey_create_ttfc", (clock() - t0) * 1000)
    ctx.time("journey_create_api", api_ms)

    with _step(ctx, "exec"):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "echo out-1; echo err-1 >&2; exit 3", "timeout_ms": 30000})
        res = (b.get("result") or b) if isinstance(b, dict) else {}
        if code != 200 or res.get("exit_code") != 3 or (res.get("stdout") or "").strip() != "out-1" \
                or (res.get("stderr") or "").strip() != "err-1":
            raise Fail(f"exec -> HTTP {code}: exit {res.get('exit_code')!r}, stdout {res.get('stdout')!r}, stderr {res.get('stderr')!r}")

    with _step(ctx, "files"):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/files/mkdir?path={g.q(d)}", {})
        if code not in (200, 201, 204):
            raise Fail(f"mkdir {d} -> HTTP {code}: {str(b)[:120]}")
        g.put_file(ctx, sid, f"{d}/a.txt", marker.encode())
        _, back = g.get_file(ctx, sid, f"{d}/a.txt")
        if back != marker.encode():
            raise Fail(f"read back {back[:60]!r}, wrote {marker!r}")
        code, lst, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/files/list?path={g.q(d)}")
        if code != 200 or "a.txt" not in str(lst):
            raise Fail(f"list {d} -> HTTP {code}, no a.txt: {str(lst)[:160]}")
        code, st, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/files/stat?path={g.q(d + '/a.txt')}")
        if code != 200 or not isinstance(st, dict) or st.get("size") != len(marker):
            raise Fail(f"stat a.txt -> HTTP {code}: {str(st)[:160]} (size should be {len(marker)})")
        blob = os.urandom(1 << 20)
        g.put_file(ctx, sid, f"{d}/blob.bin", blob)
        _, back = g.get_file(ctx, sid, f"{d}/blob.bin")
        want = hashlib.sha256(blob).hexdigest()
        if hashlib.sha256(back).hexdigest() != want:
            raise Fail(f"1 MiB round-trip changed bytes (got {len(back)} bytes)")
        if ctx.exec(sid, f"sha256sum {d}/blob.bin | cut -c1-64")[0].strip() != want:
            raise Fail("the guest's copy of the 1 MiB upload differs from what was sent")

    with _step(ctx, "move"):  # the API's move lives on the toolbox surface (what the SDKs call)
        code, b, _, _ = _http(ctx, "POST", f"/toolbox/{sid}/files/move?source={g.q(d + '/a.txt')}&destination={g.q(d + '/b.txt')}")
        if code != 200:
            raise Fail(f"toolbox move a.txt -> b.txt -> HTTP {code}: {b[:160]!r}")
        _, back = g.get_file(ctx, sid, f"{d}/b.txt")
        if back != marker.encode():
            raise Fail(f"moved file reads {back[:60]!r}")
        code, _ = g.get_file(ctx, sid, f"{d}/a.txt", expect=None)
        if code != 404:
            raise Fail(f"source still readable after move (HTTP {code})")
        code, _ = g.raw_retry(ctx, "DELETE", f"/v1/sandboxes/{sid}/files?path={g.q(d + '/b.txt')}")
        if code not in (200, 204):
            raise Fail(f"DELETE b.txt -> HTTP {code}")
        code, _ = g.get_file(ctx, sid, f"{d}/b.txt", expect=None)
        if code != 404:
            raise Fail(f"GET after DELETE -> HTTP {code}, wanted 404")

    with _step(ctx, "pty_process"):
        code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes",
                              js={"cmd": ["sh", "-c", "read x; echo got:$x"], "pty": True, "cols": 80, "rows": 24})
        j = _j(b) or {}
        if code == 409 and j.get("code") == "managed_procs_unsupported":
            ctx.note(f"template {ctx.t.template} predates managed processes: PTY step not exercised")
            ctx.metric("pty_process_supported", False)
        else:
            if code != 201 or not j.get("handle"):
                raise Fail(f"POST /processes (pty) -> HTTP {code}: {b[:160]!r}")
            h = j["handle"]
            code, b, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{sid}/processes/{h}/stdin", js={"data": "hi\n"})
            if code != 200:
                raise Fail(f"stdin -> HTTP {code}: {b[:120]!r}")
            def logs():
                c, lb, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h}/logs")
                return (_j(lb) or {}).get("stdout", "") if c == 200 else ""
            g.until(lambda: "got:hi" in logs(), 15, 0.3, "the PTY process echoing its stdin")
            code, b, _, _ = _http(ctx, "GET", f"/v1/sandboxes/{sid}/processes/{h}?wait_ms=5000", timeout=40)
            p = _j(b) or {}
            if code != 200 or p.get("running") or p.get("exit_code") != 0:
                raise Fail(f"the PTY process did not exit 0 after its input: HTTP {code} {str(p)[:160]}")

    with _step(ctx, "egress"):
        cmd = ("(command -v curl >/dev/null && curl -s -o /dev/null -w '%{http_code}' -m 15 https://example.com/) || "
               "(command -v wget >/dev/null && wget -q -T 15 -O /dev/null https://example.com/ && echo 200) || "
               "(python3 -c \"import urllib.request;print(urllib.request.urlopen('https://example.com/',timeout=15).status)\" 2>/dev/null) || echo NOTOOL")
        got = ctx.exec(sid, cmd, check_rc=False, timeout_ms=40000)[0].strip()
        if got == "NOTOOL":
            ctx.note("no curl/wget/python3 in the guest: egress not exercised")
        elif not got.endswith("200"):
            raise Fail(f"guest GET https://example.com -> {got!r}")

    with _step(ctx, "expose"):
        g.put_file(ctx, sid, "/root/index.html", marker.encode())
        g.serve_http(ctx, sid, 8765, "/root")
        code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8765, "public": True})
        url = b.get("url") if isinstance(b, dict) else None
        if code not in (200, 201) or not url:
            raise Fail(f"expose -> HTTP {code}: {str(b)[:160]}")
        ctx.time("journey_expose_api", ms)
        if not g.resolvable(url):
            raise Fail(f"the preview host of {url[:60]} does not resolve")
        hit = g.url_with_path(url, "index.html")
        t1 = clock()
        body = g.until(lambda: (lambda r: r[1].decode("utf-8", "replace") if r[0] == 200 else None)(
            g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)), 30, 0.5, "the public preview serving the page")
        ctx.time("journey_preview_first_200", (clock() - t1) * 1000)
        if marker not in body:
            raise Fail(f"the preview served {body[:60]!r}, not this sandbox's page")
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/expose/8765")
        if code not in (200, 204):
            raise Fail(f"unexpose -> HTTP {code}: {str(b)[:120]}")
        g.until(lambda: g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)[0] != 200, 30, 1,
                "the preview closing after unexpose")

    with _step(ctx, "stop"):
        sha, pid = arm_state(ctx, sid, mb=32)
        g.put_file(ctx, sid, f"{d}/persist.txt", marker.encode())
        ctx.exec(sid, "sync")
        t1 = clock()
        stop(ctx, sid)
        ctx.time("journey_stop_api", (clock() - t1) * 1000)

    with _step(ctx, "resume"):
        ctx.time("journey_resume_ttfc", timed_start(ctx, sid))
        skew = verify_same_machine(ctx, sid, sha, pid, "resume")
        ctx.metric("resume_clock_skew_s", round(skew, 3))
        _, back = g.get_file(ctx, sid, f"{d}/persist.txt")
        if back != marker.encode():
            raise Fail(f"a file written before the stop reads {back[:60]!r} after the resume")

    with _step(ctx, "fork"):
        ctx.reserve()
        t1 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=180)
        fid = b.get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not fid:
            raise Fail(f"fork -> HTTP {code}: {str(b)[:160]}")
        ctx.adopt(fid)
        ctx.wait_state(fid, {"running"}, timeout=180, step=0.25)
        first_exec(ctx, fid)
        ctx.time("journey_fork_ttfc", (clock() - t1) * 1000)
        _, fb = g.get_file(ctx, fid, f"{d}/persist.txt")
        if fb != marker.encode():
            raise Fail(f"the fork did not inherit the parent's file: {fb[:60]!r}")
        g.put_file(ctx, fid, f"{d}/persist.txt", b"fork-version")
        _, pb = g.get_file(ctx, sid, f"{d}/persist.txt")
        if pb != marker.encode():
            raise Fail(f"a write in the fork changed the parent: {pb[:60]!r}")

    with _step(ctx, "delete"):
        for x in (fid, sid):
            code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{x}", timeout=60)
            if code not in (200, 202, 204):
                raise Fail(f"DELETE {x} -> HTTP {code}: {str(b)[:120]}")
        g.until(lambda: _gone(ctx, sid) and _gone(ctx, fid), 60, 1, "both sandboxes gone after DELETE")
        ctx.sandboxes = [x for x in ctx.sandboxes if x not in (sid, fid)]
