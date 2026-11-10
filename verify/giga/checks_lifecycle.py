"""Lifecycle: create/wait/states/stop/start/pause/delete, as the e2e scripts assert them
(verify/feature-matrix-e2e.sh, e2e-30.sh, e2e-deep.sh C, incident-reliability-e2e.ts)."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, Skip, check, clock


@check("lifecycle.create_wait_running", "lifecycle")
def create_wait_running(ctx):
    """create {"wait":true} blocks until running, and GET agrees (feature-matrix)."""
    ctx.reserve()
    t0 = clock()
    code, b, ms = ctx.req("POST", "/v1/sandboxes", {"template": ctx.t.template, "cpu": ctx.t.shape[0],
                                                    "ram_mb": ctx.t.shape[1], "disk_gb": ctx.t.shape[2],
                                                    "metadata": {"giga_run": ctx.run_id}, "wait": True}, timeout=180)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"create wait -> HTTP {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    ctx.time("create_wait_api", ms)
    ctx.metric("via", b.get("via"))
    if b.get("state") != "running":
        raise Fail(f"create wait returned state {b.get('state')!r}, not running")
    if g.state_of(ctx, b["id"]) != "running":
        raise Fail(f"GET after create wait reads {g.state_of(ctx, b['id'])!r}")
    ctx.time("create_wait_to_get", (clock() - t0) * 1000)


@check("lifecycle.get_and_list", "lifecycle")
def get_and_list(ctx):
    """GET /:id returns the sandbox with its id/state/template; list and paginated list include it (e2e-30 9-10)."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code != 200 or b.get("id") != sid or b.get("state") != "running":
        raise Fail(f"GET -> {code} {str(b)[:200]}")
    code, rows, _ = ctx.req("GET", "/v1/sandboxes")
    lst = rows if isinstance(rows, list) else (rows or {}).get("sandboxes") or (rows or {}).get("data") or []
    if code != 200 or not any(r.get("id") == sid for r in lst):
        raise Fail(f"list -> {code}, {len(lst)} rows, {sid} not among them")
    code, page, _ = ctx.req("GET", "/v1/sandboxes?paginated=true&limit=5")
    if code != 200:
        raise Fail(f"paginated list -> {code}: {str(page)[:200]}")
    # The page's total and rows come from one snapshot, and each row carries
    # the page lookups merged onto it (#2778: page + total in one statement,
    # lookups together).
    rows_p, total = (page or {}).get("rows"), (page or {}).get("total")
    if not isinstance(rows_p, list) or not isinstance(total, int) or not rows_p:
        raise Fail(f"paginated list shape: {str(page)[:200]}")
    if total < len(rows_p) or (page or {}).get("has_more") != (len(rows_p) < total):
        raise Fail(f"paginated list total={total} rows={len(rows_p)} has_more={(page or {}).get('has_more')!r}")
    for r in rows_p:
        missing = [k for k in ("root_disk", "scratch_disk", "live_resize", "templateName") if k not in r]
        leaked = [k for k in ("listTotal", "__tplMin") if k in r]
        if missing or leaked:
            raise Fail(f"paginated row {r.get('id')}: missing {missing}, internal {leaked}")


@check("lifecycle.stop_start_wait_params", "lifecycle")
def stop_start_wait_params(ctx):
    """stop?wait_for_state=stopped and start?wait_for_state=running block until the state (feature-matrix)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "echo persist > /root/p.txt && sync")
    g.arm_freeze_witness(ctx, sid)
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=180)
    ctx.time("stop_wait", ms)
    if code not in (200, 202) or (b or {}).get("state") != "stopped":
        raise Fail(f"stop?wait_for_state=stopped -> {code} state={(b or {}).get('state')!r}")
    g.hold_stopped()
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running&wait_timeout_ms=100000", {}, timeout=180)
    ctx.time("start_wait", ms)
    if code not in (200, 202) or (b or {}).get("state") != "running":
        raise Fail(f"start?wait_for_state=running -> {code} state={(b or {}).get('state')!r}")
    if ctx.exec(sid, "cat /root/p.txt")[0].strip() != "persist":
        raise Fail("data written before stop is gone after start")
    g.verify_froze(ctx, sid, "stop?wait_for_state")


@check("lifecycle.state_machine_conflicts", "lifecycle")
def state_machine_conflicts(ctx):
    """start of running -> 409|200; stop of stopped -> 409|200; never 5xx (e2e-deep 12, 15)."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, retry_503=False)
    if code not in (200, 202, 409):
        raise Fail(f"start of running -> {code}: {str(b)[:160]}")
    g.stop(ctx, sid)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, retry_503=False)
    if code not in (200, 202, 409):
        raise Fail(f"stop of stopped -> {code}: {str(b)[:160]}")


@check("lifecycle.pause_resume", "lifecycle")
def pause_resume(ctx):
    """pause then resume returns to running and the guest still answers (e2e-30 20)."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/pause", {})
    if code not in (200, 202):
        raise Fail(f"pause -> {code}: {str(b)[:160]}")
    time.sleep(1)
    ctx.metric("paused_state", g.state_of(ctx, sid))
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/resume", {})
    if code not in (200, 202):
        raise Fail(f"resume -> {code}: {str(b)[:160]}")
    said = (b or {}).get("state") if isinstance(b, dict) else None
    # A 2xx resume must END running. Dev 2026-10-16: /resume answered 200 'migrating'
    # for a move that could not happen (the pause had not uploaded its snapshot yet),
    # and the box quietly fell back to 'stopped' 30 s later. A handoff can show
    # 'stopped' for a few milliseconds, so only a stop that persists counts.
    end, stopped_since = time.time() + 60, None
    while True:
        st = g.state_of(ctx, sid)
        if st == "running":
            break
        if st in ("stopped", "failed-start", "error"):
            stopped_since = stopped_since or time.time()
            if time.time() - stopped_since >= 5:
                raise Fail(f"resume answered {code} {said!r}, then the box fell back to {st!r}: "
                           "the platform accepted a resume it could not carry out")
        else:
            stopped_since = None
        if time.time() > end:
            raise Fail(f"resume answered {code} {said!r}; state {st!r} after 60 s, wanted running")
        time.sleep(0.2)
    if said == "migrating":
        ctx.note("resume relocated the box to another host")
    if ctx.exec(sid, "echo back")[0].strip() != "back":
        raise Fail("guest does not answer after pause/resume")
    ctx.time("resume_to_exec", (clock() - t0) * 1000)


@check("lifecycle.delete_twice_then_404", "lifecycle")
def delete_twice(ctx):
    """DELETE removes the sandbox: a second DELETE is 404|2xx, GET is 404 sandbox_not_found (incident-reliability)."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}", retry_503=False)
    if code not in (200, 202, 204):
        raise Fail(f"DELETE -> {code}: {str(b)[:160]}")
    code2, b2, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}", retry_503=False)
    if code2 >= 500:
        raise Fail(f"second DELETE -> {code2}: {str(b2)[:160]}")

    def gone():
        c, bb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        return (c, (bb or {}).get("code") if isinstance(bb, dict) else None) if c == 404 else None
    c, why = g.until(gone, 60, 1, "GET of a deleted sandbox -> 404")
    if why not in (None, "sandbox_not_found"):
        raise Fail(f"deleted sandbox 404 carries code {why!r}, wanted sandbox_not_found")


@check("lifecycle.delete_stops_the_machine", "lifecycle")
def delete_stops_machine(ctx):
    """DELETE ends the machine, not just its row: a public port it served stops answering
    within 90 s. A delete the API only claimed (the VM kept running, billed and serving)
    passes every API read, so only the guest's own port can tell (mutation delete_lie)."""
    sid, _ = ctx.create(template=ctx.t.meta.get("net_template") or ctx.t.template)
    marker = f"giga-alive-{ctx.run_id}"
    g.put_file(ctx, sid, "/root/index.html", marker.encode())
    g.serve_http(ctx, sid, 8767, "/root")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8767, "public": True})
    url = (b or {}).get("url") if isinstance(b, dict) else None
    if code not in (200, 201) or not url:
        raise Fail(f"expose -> {code}: {str(b)[:160]}")
    if not g.resolvable(url):
        raise Skip(f"preview host of {url[:60]} does not resolve from this runner")
    hit = g.url_with_path(url, "index.html")

    def serving():
        c, body = g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)
        return c == 200 and marker.encode() in body
    try:
        g.until(serving, 45, 1, "the public port serving the marker before the delete")
    except Fail as e:
        raise Skip(f"the edge cannot reach this guest's port ({str(e)[:120]}); network.* owns that")
    t0 = clock()
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}", retry_503=False)
    if code not in (200, 202, 204):
        raise Fail(f"DELETE -> {code}: {str(b)[:160]}")

    def dead():
        c, body = g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=10)
        return None if (c == 200 and marker.encode() in body) else (c or -1)
    try:
        c = g.until(dead, 90, 2, "the deleted sandbox's port going dark")
    except Fail:
        raise Fail(f"90 s after DELETE answered {code}, the sandbox's public port still serves its page: "
                   "the machine was never stopped")
    ctx.time("delete_to_port_dark", (clock() - t0) * 1000)
    ctx.metric("after_delete_status", c)


@check("lifecycle.nonexistent_404", "lifecycle")
def nonexistent_404(ctx):
    """GET of a missing or oversize id is a 404, never a 500 (e2e-deep 16, 47)."""
    for sid in ("sbx_doesnotexist_zzzz", "a" * 500):
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", retry_503=False)
        if code != 404:
            raise Fail(f"GET {sid[:24]}… -> {code}, wanted 404: {str(b)[:120]}")


@check("lifecycle.three_stop_start_cycles", "lifecycle", cost="heavy")
def three_cycles(ctx):
    """Three stop/start cycles keep the data (incident-reliability)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "head -c 4M /dev/urandom > /root/cyc.bin && sha256sum /root/cyc.bin > /root/cyc.sha && sync")
    for i in range(3):
        g.stop(ctx, sid)
        t0 = clock()
        g.start(ctx, sid)
        ctx.time("start_to_running", (clock() - t0) * 1000)
        out, rc, _ = ctx.exec(sid, "sha256sum -c /root/cyc.sha", check_rc=False)
        if rc != 0 or "OK" not in out:
            raise Fail(f"cycle {i + 1}: checksum failed after stop/start: {out[:120]!r}")


@check("lifecycle.patch_name_and_read_surfaces", "lifecycle")
def patch_name(ctx):
    """PATCH /:id renames; usage, metrics, logs and network read 200 on a running sandbox."""
    sid, _ = ctx.create()
    name = f"giga-{ctx.run_id[-6:]}"
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}", {"name": name})
    if code != 200:
        raise Fail(f"PATCH name -> {code}: {str(b)[:160]}")
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if (b or {}).get("name") != name:
        raise Fail(f"name after PATCH reads {(b or {}).get('name')!r}")
    for path in ("usage", "metrics", "logs", "network"):
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/{path}", timeout=30)
        if code != 200:
            raise Fail(f"GET /:id/{path} -> {code}: {str(b)[:160]}")


@check("lifecycle.events_timeline", "lifecycle")
def events_timeline(ctx):
    """GET /:id/events answers the documented page for the caller's own sandbox (events newest first,
    next_cursor, each event time/type/severity/message/detail), carries nothing of the machine it ran
    on, honors limit, and is a 404 for a sandbox that is not the caller's."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/events?limit=5", timeout=30)
    if code != 200 or not isinstance(b, dict) or set(b) != {"events", "next_cursor"} or not isinstance(b["events"], list):
        raise Fail(f"GET /:id/events -> {code}: {str(b)[:200]}")
    if len(b["events"]) > 5:
        raise Fail(f"limit=5 returned {len(b['events'])} events")
    for e in b["events"]:
        if set(e) != {"id", "time", "type", "severity", "message", "detail"} or e["severity"] not in ("info", "warn", "error"):
            raise Fail(f"event shape: {str(e)[:200]}")
    text = str(b)
    for leak in ("host_id", "hostId", "internal_ip", "10.42."):
        if leak in text:
            raise Fail(f"events carry {leak!r}: {text[:200]}")
    code, b, _ = ctx.req("GET", "/v1/sandboxes/sbx_00000000000000000000000000/events", timeout=30)
    if code != 404:
        raise Fail(f"events of a sandbox that is not ours -> {code}, wanted 404")


# A live process holding 1 GiB it wrote: its pid and the sha of what it holds, recomputed on SIGUSR1.
_HOLDER = r'''
import hashlib, os, signal, time
buf = bytearray(1 << 30)
for off in range(0, len(buf), 1 << 20):
    buf[off:off + (1 << 20)] = os.urandom(1 << 20)
def dump(path):
    tmp = path + ".tmp"
    open(tmp, "w").write(hashlib.sha256(buf).hexdigest())
    os.rename(tmp, path)
signal.signal(signal.SIGUSR1, lambda *_: dump("/tmp/giga-hold.sha2"))
open("/tmp/giga-hold.pid", "w").write(str(os.getpid()))
dump("/tmp/giga-hold.sha")
while True:
    time.sleep(3600)
'''


@check("lifecycle.resume_keeps_a_live_process_and_its_memory", "lifecycle", cost="heavy")
def resume_keeps_memory(ctx):
    """A 4 GiB sandbox with a live process holding 1 GiB it wrote is stopped and started: the start
    restores the memory image (the same pid is alive, not a cold boot) and the 1 GiB reads back with the
    same sha256. A stop-snapshot resume restores CH paused and lets the guest run only after the image
    warm (pause.go resumeRestorePaused): a guest let run on a cold image, or one never resumed, fails here."""
    sid, _ = ctx.create(shape=(2, 4096, 10))
    if "NOPY" in ctx.exec(sid, "command -v python3 >/dev/null 2>&1 || echo NOPY", check_rc=False)[0]:
        raise Skip("the target template has no python3 to hold memory")
    ctx.exec(sid, "cat > /tmp/giga-hold.py <<'PTEOF'\n" + _HOLDER + "\nPTEOF\n"
                  "setsid python3 /tmp/giga-hold.py </dev/null >/tmp/giga-hold.log 2>&1 &\n"
                  + g.sh_wait_file("/tmp/giga-hold.sha", tries=1200), timeout_ms=90000)
    before = ctx.exec(sid, "cat /tmp/giga-hold.pid; echo; cat /tmp/giga-hold.sha", check_rc=False)[0].split()
    if len(before) != 2 or len(before[1]) != 64:
        raise Fail(f"the holder did not start: {before} {ctx.exec(sid, 'tail -3 /tmp/giga-hold.log', check_rc=False)[0][:200]!r}")
    pid, sha = before
    g.stop(ctx, sid)
    t0 = clock()
    g.start(ctx, sid)
    ctx.time("stop_start_resume", (clock() - t0) * 1000)
    out = ctx.exec(sid, f"if kill -0 {pid} 2>/dev/null; then kill -USR1 {pid}; {g.sh_wait_file('/tmp/giga-hold.sha2', tries=600)}; "
                        f"echo ALIVE; cat /tmp/giga-hold.sha2; else echo GONE; fi", check_rc=False, timeout_ms=60000)[0].split()
    if not out or out[0] != "ALIVE":
        raise Fail(f"process {pid} is gone after stop/start: the start did not restore the memory image")
    if len(out) < 2 or out[1] != sha:
        raise Fail(f"the 1 GiB a live process held reads back different after stop/start: {out[1:2]} vs {sha}")
