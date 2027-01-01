"""Stateful templates (docs/templates.md#start-sandboxes-with-processes-running): a template built
from code with capture "stateful" is captured, memory included, once its capture condition passes,
and sandboxes created from it start from that capture with the template's process already running.

The template's entrypoint sleeps 20 s, then writes a random marker to /dev/shm (RAM) and becomes a
long sleep under the same PID. A cold boot cannot show that marker sooner than 20 s after it boots,
so a marker that answers the first exec within a few seconds of the create came from the capture.
"""
from __future__ import annotations

import re
import shlex
import time
from concurrent.futures import ThreadPoolExecutor

from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
import json
import os

import gutil as g
from core import Fail, Skip, check, clock, request_pause

WARM_AFTER_S = 20
ENTRYPOINT = (f"sleep {WARM_AFTER_S}; echo $$ > /dev/shm/giga-warm-pid; "
              "head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \\n' > /dev/shm/giga-warm; exec sleep 2147483647")
PROBE = ("cat /dev/shm/giga-warm 2>/dev/null; echo; p=$(cat /dev/shm/giga-warm-pid 2>/dev/null); "
         "[ -n \"$p\" ] && kill -0 \"$p\" 2>/dev/null && echo \"alive $p $(tr '\\0' ' ' < /proc/$p/cmdline)\"")
BAKE_WAIT_S = 600


def _marker(ctx, sid, t0, deadline_s):
    """(marker, alive-line, ms from t0) once the marker is readable, or None by deadline_s after t0."""
    while clock() - t0 < deadline_s:
        out, _, _ = ctx.exec(sid, PROBE, timeout_ms=15000, check_rc=False)
        lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
        if lines and len(lines[0]) == 32:
            return lines[0], (lines[1] if len(lines) > 1 else ""), (clock() - t0) * 1000
        time.sleep(1)
    return None


@check("template.stateful_capture_warm_spawn", "template", kind="correctness", cost="heavy", needs=("fleet",))
def stateful_capture_warm_spawn(ctx):
    """POST /v1/templates/from-spec with capture "stateful" and capture_condition {cmd} (the body the
    SDKs' Template.stateful() sends): the template row keeps the capture; once a host holds the warm
    capture, a create answers via "restore" and its first exec already reads the marker the
    entrypoint wrote 20 s into the builder's life, with that process alive under its PID. Times
    stateful_spawn_ready_ms (create call to marker readable) and stateful_bake_wait_ms (template
    ready to the first warm create)."""
    name = f"giga-warm-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "entrypoint": ENTRYPOINT, "size_mb": 1024, "default_ram_mb": 512,
        "capture": "stateful", "capture_condition": {"cmd": "test -s /dev/shm/giga-warm", "timeoutSec": 300},
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        code, t, _ = ctx.req("GET", f"/v1/templates/{tid}", timeout=30)
        if code != 200 or (t or {}).get("capture") != "stateful":
            raise Fail(f"the built template reads capture={(t or {}).get('capture')!r}: from-spec dropped the capture fields")
        ready_at = clock()
        cold = 0
        while True:
            t0 = clock()
            sid, sb = create_bare(ctx, name)
            if sb.get("via") == "restore":
                got = _marker(ctx, sid, t0, WARM_AFTER_S - 5)
                if not got:
                    raise Fail(f"{sid} came up via restore but its marker was not readable within "
                               f"{WARM_AFTER_S - 5} s: the capture did not carry /dev/shm")
                marker, alive, ms = got
                if not alive.startswith("alive ") or "sleep" not in alive:
                    raise Fail(f"{sid}: the entrypoint's process from the capture is not running ({alive!r})")
                ctx.metric("stateful_spawn_ready_ms", round(ms))
                ctx.metric("stateful_bake_wait_ms", round((t0 - ready_at) * 1000))
                ctx.metric("stateful_cold_spawns_before_warm", cold)
                ctx.delete(sid)
                return
            cold += 1
            ctx.delete(sid)
            if clock() - ready_at > BAKE_WAIT_S:
                raise Fail(f"no create came up via restore in {BAKE_WAIT_S} s after the template was ready "
                           f"({cold} cold boots): the warm capture was never made")
            time.sleep(20)
    finally:
        drop_template(ctx, tid)


BURST = 8                 # under the per-IP spawn burst of 20, so the rate limiter is not what this times
DENSIFY_SETTLE_S = 60     # the host densifies a new capture in the background (host-agent densify.go)
# A restore whose guest never answered waits ~20 s, then cold-boots: ~30 s. All 8 restores land on the one host
# holding the capture (placement ranks capture locality first), ~550 ms each alone, so 10 s still separates a
# slow burst from the dead-guest fallback without failing on a busy host.
RESTORE_CEILING_MS = 10000


def _timed_create(ctx, template):
    """One create of the template's defaults, waited to running: (ms, status, body). No bookkeeping:
    the caller records the ids on its own thread."""
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {"template": template, "wait": True,
                                                   "metadata": {"giga_run": ctx.run_id}}, timeout=180)
    return (clock() - t0) * 1000, code, b if isinstance(b, dict) else {}


@check("template.stateful_burst_restore", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_burst_restore(ctx):
    """8 creates at once of a stateful template whose capture is on the host: each that restores comes up
    in under 10 s (none waits out an unreachable guest and falls back to a cold boot). Times
    burst_restore_create_p50_ms / _max_ms next to solo_restore_create_ms, the one-at-a-time restore."""
    if ctx.created + BURST + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    restore_densify = _densify_on(ctx)
    try:
        _stateful_burst_restore(ctx)
    finally:
        restore_densify()


CONFIG_SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _admin_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _densify_on(ctx):
    """With the operator key (meta.admin_key_file), turn templateDensify and restoreFastNet on for this
    run's org, so the capture below is densified on its host (host-agent densify.go) and its restores skip
    the shell MAC stamp (restoreCloneOpts); returns the undo. Without the key the check still runs, on a
    sparse capture with the stamp."""
    admin = _admin_key(ctx)
    if not admin:
        ctx.metric("template_densify", "not set (no operator key)")
        return lambda: None
    undo = _org_overrides_on(ctx, admin, ("templateDensify", "restoreFastNet"))
    ctx.metric("template_densify", True)
    ctx.metric("restore_fast_net", True)
    return undo


def _org_overrides_on(ctx, admin, fields, off=()):
    """Turn the boolean org overrides `fields` on, and `off` off, for this run's org (PATCH
    /internal/admin/org-overrides) and wait for every control-plane node to read them; returns the undo, run here
    too when the wait raises."""
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}")

    def patch(body):
        c, b = g.raw(ctx, "PATCH", f"/internal/admin/org-overrides/{org}", data=json.dumps(body).encode(), auth=False,
                     timeout=30, headers={"Authorization": f"Bearer {admin}", "Content-Type": "application/json"})
        b = g.jbody(b)
        if c != 200 or not isinstance(b, dict):
            raise Fail(f"PATCH org-overrides {body} -> {c}: {str(b)[:200]}")
        return b

    want = {**{f: True for f in fields}, **{f: False for f in off}}
    old = patch({"set": want}).get("old") or {}

    def undo():
        # A field that already had the value this run set stays (a deliberate grant, or an overlapping run's,
        # which that run's own undo takes back); one that had the other value goes back to it; one this run added
        # is unset. Putting back a value this run read would let two overlapping runs leave it set for good.
        back = {f: old[f] for f, v in want.items() if isinstance(old.get(f), bool) and old[f] is not v}
        unset = [f for f in want if not isinstance(old.get(f), bool)]
        if back or unset:
            patch({**({"set": back} if back else {}), **({"unset": unset} if unset else {})})

    try:
        request_pause(ctx, CONFIG_SETTLE_S)
    except BaseException:
        undo()
        raise
    return undo


def _stateful_burst_restore(ctx):
    name = f"giga-burst-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        ready_at = clock()
        while True:
            sid, sb = create_bare(ctx, name)
            ctx.delete(sid)
            if sb.get("via") == "restore":
                break
            if clock() - ready_at > BAKE_WAIT_S:
                raise Fail(f"no create came up via restore in {BAKE_WAIT_S} s after the template was ready")
            time.sleep(20)
        time.sleep(DENSIFY_SETTLE_S)
        solo_ms, code, sb = _timed_create(ctx, name)
        if code not in (200, 201, 202) or not sb.get("id"):
            raise Fail(f"solo create -> {code}: {str(sb)[:160]}")
        ctx.created += 1
        ctx.sandboxes.append(sb["id"])
        ctx.delete(sb["id"])
        with ThreadPoolExecutor(max_workers=BURST) as pool:
            results = list(pool.map(lambda _: _timed_create(ctx, name), range(BURST)))
        for _, _, body in results:
            if body.get("id"):
                ctx.created += 1
                ctx.sandboxes.append(body["id"])
        bad = [(c, str(body)[:120]) for _, c, body in results if c not in (200, 201, 202) or body.get("state") != "running"]
        if bad:
            raise Fail(f"{len(bad)} of {BURST} creates at once did not come up running: {bad[:2]}")
        restores = sorted(ms for ms, _, body in results if body.get("via") == "restore")
        cold = sorted(ms for ms, _, body in results if body.get("via") != "restore")
        ctx.metric("solo_restore_create_ms", round(solo_ms) if sb.get("via") == "restore" else None)
        ctx.metric("burst_restores", len(restores))
        ctx.metric("burst_restore_create_p50_ms", round(restores[len(restores) // 2]) if restores else None)
        ctx.metric("burst_restore_create_max_ms", round(restores[-1]) if restores else None)
        ctx.metric("burst_cold_create_max_ms", round(cold[-1]) if cold else None)
        if not restores:
            raise Fail(f"none of {BURST} creates at once restored from the capture (all cold-boot)")
        # A restore can report running with a dead disk: Dev 2026-12-04, restored guests whose first virtio-blk
        # request carried a garbage guest address answered every file read with EIO while the sandbox read
        # "running". The capture drops the guest's page cache, so these reads go to the disk.
        dead = []
        for _, _, body in results:
            if body.get("via") != "restore":
                continue
            out, rc, _ = ctx.exec(body["id"], "dirname /a/b && cat /bin/ls >/dev/null && echo DISK_OK",
                                  timeout_ms=15000, check_rc=False)
            if "DISK_OK" not in out:
                dead.append((body["id"], rc, out[:120]))
        ctx.metric("burst_restores_disk_dead", len(dead))
        if dead:
            raise Fail(f"{len(dead)} of {len(restores)} restored sandboxes cannot read their disk: {dead[:2]}")
        if restores[-1] > RESTORE_CEILING_MS:
            raise Fail(f"a restore in a burst of {BURST} took {restores[-1]:.0f} ms (ceiling {RESTORE_CEILING_MS}): "
                       f"restores {[round(x) for x in restores]}")
    finally:
        drop_template(ctx, tid)


# A rootfs over densify's dense caps (host-agent densifyMaxApparent, 16 GiB) is compacted instead of skipped: holes
# kept, each data run in an allocation of its own. Prod us-node1 2026-12-12: a 20 GiB stateful rootfs with ~1,800
# extents was skipped, and a 100-restore burst queued its reflinks to clone= p95 3,106 ms. 17 GiB is over the cap
# and under the 20 GiB default org template limit. A compact-only capture (templateCompact, host-agent
# compact-wanted) is compacted at any size and never densified, so its check takes 1 GiB, under the caps.
COMPACT_SIZE_MB = 17 << 10
COMPACT_ONLY_SIZE_MB = 1024
DENSE_CAP = 16 << 30
COMPACT_EXTENT_BYTES = 32 << 20  # host-agent densifyCompactExtentBytes
COMPACT_WAIT_S = 1800  # one densify at a time per host: it may queue behind a browser's 10 GiB dense copy
# "<apparent> <512-byte blocks> <extents, one per FIEMAP extent> <data runs> <data bytes> <markers>", or "missing".
# filefrag's own count merges extents that touch on disk, so -v's lines are counted; the runs are
# SEEK_DATA/SEEK_HOLE's; markers is d (densify-wanted) or -, then c (compact-wanted) or -.
ROOTFS_STATE = ('[ -f "$f" ] || { echo missing; exit 0; }; '
                'echo $(stat -c "%s %b" "$f") $(filefrag -v "$f" | grep -cE "^ *[0-9]+:") '
                '$(xfs_io -r -c "seek -a -r 0" "$f" | awk -v sz="$(stat -c %s "$f")" '
                '\'$1=="DATA"{d=$2;n++} $1=="HOLE"&&d!=""{t+=$2-d;d=""} END{if(d!="")t+=sz-d; print n+0, t+0}\') '
                '$([ -f "$(dirname "$f")/densify-wanted" ] && printf %s d || printf %s -)'
                '$([ -f "$(dirname "$f")/compact-wanted" ] && printf %s c || printf %s -)')


def _compact_state(hk, snap):
    from checks_browsers_dense_template import _on
    out = _on(hk, f"f=/var/platinum/data/snapshot-templates/{snap}/rootfs-template.ext4; " + ROOTFS_STATE).split()
    if out == ["missing"]:
        return None
    if len(out) != 6 or len(out[5]) != 2:
        raise Fail(f"{snap}: unexpected rootfs state {' '.join(out)[:120]!r}")
    apparent, blocks, extents, runs, data = map(int, out[:5])
    return {"apparent": apparent, "allocated": blocks * 512, "extents": extents, "runs": runs, "data": data,
            "limit": runs + data // COMPACT_EXTENT_BYTES + 1,
            "densify_wanted": out[5][0] == "d", "compact_wanted": out[5][1] == "c"}


# serial: it sets an org override, as template.stateful_burst_restore does.
@check("template.stateful_compact_rootfs", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_compact_rootfs(ctx):
    """A stateful template over densify's dense caps (17 GiB disk), its org with templateDensify: the capture's
    rootfs on its host ends compact (host-agent densify.go): the host logs that it compacted it (mode=compact) or
    found it compact already, never that it skipped or failed it; its holes are kept, it has at most one extent per
    data run plus one per 32 MiB of data, and a sandbox restored from it reads its disk. Needs the operator
    credential and host access. Reports template_extents, template_data_runs and compact_rewrote."""
    _stateful_compact(ctx, COMPACT_SIZE_MB, densify=True)


# serial: it sets org overrides, as template.stateful_burst_restore does.
@check("template.stateful_compact_only_rootfs", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_compact_only_rootfs(ctx):
    """A 1 GiB stateful template, under densify's dense caps, its org with templateCompact and templateDensify off
    (flags.template_compact's per-org form): the capture carries compact-wanted alone, and its rootfs on its host
    ends compact, never dense: the host logs mode=compact or already compact, never skipped or failed; its holes
    are kept, it has at most one extent per data run plus one per 32 MiB of data, and a sandbox restored from it
    reads its disk. Needs the operator credential and host access. Reports template_extents, template_data_runs and
    compact_rewrote."""
    _stateful_compact(ctx, COMPACT_ONLY_SIZE_MB, densify=False)


def _stateful_compact(ctx, size_mb, densify):
    """The compact checks' body. densify: the org gets templateDensify, the capture must carry densify-wanted and be
    over the dense caps. Otherwise the org gets templateCompact with templateDensify off, and the capture must carry
    compact-wanted alone (densify would win, and fill the holes under the caps)."""
    from checks_browsers_dense_template import _on
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator credential (meta.admin_key_file) to set the run's org's template overrides")
    if not g.target_hosts(ctx):
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the rootfs is read on its host")
    if ctx.created + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    since = int(time.time()) - 300  # the host's journal from before the build; its clock may differ a little
    if densify:
        undo = _org_overrides_on(ctx, admin, ("templateDensify",))
    else:
        undo = _org_overrides_on(ctx, admin, ("templateCompact",), off=("templateDensify",))
    name = f"giga-{'compact' if densify else 'conly'}-{ctx.run_id.lower()}"[:64]
    tid = None
    try:
        code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
            "name": name, "base_image": BASE_IMAGE, "size_mb": size_mb, "default_ram_mb": 512, "capture": "stateful",
        }, timeout=120)
        tid = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 202) or not tid:
            raise Fail(f"from-spec ({size_mb} MB) -> {code}: {str(b)[:200]}")
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        sid = _warm_create(ctx, name)  # it restored, so its host holds the capture
        hk = g.sandbox_host(ctx, sid)
        ctx.delete(sid)
        snap = f"stateful-{tid}"

        def journal():
            return _on(hk, f"journalctl -u platinum-host-agent --since @{since} --no-pager -o cat | "
                           f"grep -F {shlex.quote('densify ' + snap)} || true").splitlines()

        def compact():
            lines = journal()
            # A failed densify logs "(restores keep the sparse rootfs)"; "a newer capture wins" is a recapture
            # landing mid-copy, whose own densify follows, and an fsync warning comes after a good swap.
            bad = [ln for ln in lines if f"densify {snap} skipped" in ln
                   or ("restores keep the sparse rootfs" in ln and "a newer capture wins" not in ln)]
            if bad:
                raise Fail(f"the host did not compact {snap}: {bad[-1][:240]}")
            done = any(f"densify {snap} mode=compact" in ln or f"densify {snap} already compact" in ln for ln in lines)
            cur = _compact_state(hk, snap)
            if cur is None:
                raise Fail(f"{snap} has no rootfs on {hk[0]}, the host its restore ran on")
            if densify and cur["apparent"] <= DENSE_CAP:
                raise Fail(f"{snap} is {cur['apparent'] >> 20} MiB apparent, not over the {DENSE_CAP >> 30} GiB dense cap: "
                           "this check would prove nothing")
            if densify and not cur["densify_wanted"]:
                raise Fail(f"{snap} was captured without the densify-wanted marker: templateDensify did not reach the capture")
            if not densify and (cur["densify_wanted"] or not cur["compact_wanted"]):
                raise Fail(f"{snap} carries densify-wanted={cur['densify_wanted']} compact-wanted={cur['compact_wanted']}: "
                           "templateCompact without templateDensify must ask for compact-wanted alone")
            ctx.note(f"{snap}: {cur['extents']} extents, {cur['runs']} data runs, {cur['data'] >> 20} MiB of data, "
                     f"{cur['allocated'] >> 20} of {cur['apparent'] >> 20} MiB allocated")
            return cur if done and cur["extents"] <= cur["limit"] else None
        end = g.until(compact, COMPACT_WAIT_S, 15, f"{snap}'s rootfs compact on {hk[0]} (mode=compact or already compact)")
        if end["allocated"] >= end["apparent"]:
            raise Fail(f"{snap}: {end['allocated'] >> 20} of {end['apparent'] >> 20} MiB allocated: no holes left (a dense "
                       "build, or the copy filled them)")
        perf = "\n".join(ln for ln in journal() if f"densify {snap} mode=compact" in ln)
        m = re.search(r"extents=(-?\d+)->(-?\d+) copy=(\d+)ms", perf)
        ctx.metric("compact_rewrote", bool(m))
        ctx.metric("template_extents_as_captured", int(m.group(1)) if m else None)
        ctx.metric("compact_copy_ms", int(m.group(3)) if m else None)
        ctx.metric("template_extents", end["extents"])
        ctx.metric("template_data_runs", end["runs"])
        t0 = clock()
        sid = _warm_create(ctx, name)
        ctx.time("compact_restore_create_ms", (clock() - t0) * 1000)
        out, rc, _ = ctx.exec(sid, "dirname /a/b && cat /bin/ls >/dev/null && echo DISK_OK", timeout_ms=15000, check_rc=False)
        if "DISK_OK" not in out:
            raise Fail(f"{sid}, restored from the compacted capture, cannot read its disk (rc {rc}): {out[:120]}")
    finally:
        try:
            if tid:
                drop_template(ctx, tid)
        finally:
            undo()


# A capture whose memory image has its all-zero page runs punched to holes (flags.template_zero_holes per org:
# templateZeroHoles; host-agent template_zero_holes.go). The builder's entrypoint leaves, in guest RAM (/dev/shm),
# 32 MiB of random bytes with their sha256 and 32 MiB of zeros, then the warm marker. A clone must read all of it
# back: the zeros come from the punched holes, the random bytes and their sum from the data the punch kept.
ZH_MIB = 32
ZH_ENTRYPOINT = (f"sleep {WARM_AFTER_S}; head -c {ZH_MIB << 20} /dev/urandom > /dev/shm/zh-blob; "
                 "sha256sum /dev/shm/zh-blob | cut -c1-64 > /dev/shm/zh-sum; "
                 f"head -c {ZH_MIB << 20} /dev/zero > /dev/shm/zh-zero; " + ENTRYPOINT.split('; ', 1)[1])
ZH_PROBE = (f"echo sum=$(sha256sum /dev/shm/zh-blob | cut -c1-64) want=$(cat /dev/shm/zh-sum) "
            f"zero=$(cmp -n {ZH_MIB << 20} /dev/shm/zh-zero /dev/zero >/dev/null 2>&1 && echo ok || echo bad) "
            "size=$(stat -c %s /dev/shm/zh-zero)")
ZH_LINE = re.compile(r"template-zero-holes (\S+) punched=(\d+) of data=(\d+) pages")


# serial: it sets an org override, as template.stateful_compact_only_rootfs does.
@check("template.stateful_zero_holes", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_zero_holes(ctx):
    """A 512 MiB stateful template, its org with templateZeroHoles (flags.template_zero_holes' per-org form): the
    host that captured it logs that it punched the memory image's zero page runs (template-zero-holes <snap>
    punched=N of data=M pages, N > 0), the image then allocates no more than its M - N data pages, and a sandbox
    restored from it reads back what its builder left in RAM: 32 MiB of random bytes matching their sha256, 32 MiB of
    zeros, the warm marker and its live process. Needs the operator credential and host access. Reports
    zero_holes_punched_pages, zero_holes_data_pages and zero_holes_image_mib."""
    from checks_browsers_dense_template import _on
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator credential (meta.admin_key_file) to set the run's org's templateZeroHoles")
    if not g.target_hosts(ctx):
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the memory image is read on its host")
    if ctx.created + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    since = int(time.time()) - 300  # the host's journal from before the build; its clock may differ a little
    undo = _org_overrides_on(ctx, admin, ("templateZeroHoles",))
    name = f"giga-zh-{ctx.run_id.lower()}"[:64]
    tid = None
    try:
        code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
            "name": name, "base_image": BASE_IMAGE, "entrypoint": ZH_ENTRYPOINT, "size_mb": 1024, "default_ram_mb": 512,
            "capture": "stateful", "capture_condition": {"cmd": "test -s /dev/shm/giga-warm", "timeoutSec": 300},
        }, timeout=120)
        tid = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 202) or not tid:
            raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        sid = _warm_create(ctx, name)  # it restored, so its host holds the capture
        hk = g.sandbox_host(ctx, sid)
        got = _marker(ctx, sid, clock(), 30)
        if not got:
            raise Fail(f"{sid} came up via restore but its warm marker is not readable: the capture lost guest RAM")
        _, alive, _ = got
        if not alive.startswith("alive ") or "sleep" not in alive:
            raise Fail(f"{sid}: the entrypoint's process from the capture is not running ({alive!r})")
        out, rc, _ = ctx.exec(sid, ZH_PROBE, timeout_ms=30000, check_rc=False)
        kv = dict(x.split("=", 1) for x in out.split() if "=" in x)
        if kv.get("size") != str(ZH_MIB << 20) or kv.get("zero") != "ok":
            raise Fail(f"{sid}: the {ZH_MIB} MiB of zeros the builder left in RAM do not read back as zeros: {out[:200]!r}")
        if not kv.get("sum") or kv.get("sum") != kv.get("want"):
            raise Fail(f"{sid}: the random bytes the builder left in RAM changed: {out[:200]!r}")
        snap = f"stateful-{tid}"
        lines = _on(hk, f"journalctl -u platinum-host-agent --since @{since} --no-pager -o cat | "
                        f"grep -F {shlex.quote('template-zero-holes ' + snap)} || true").splitlines()
        hit = [m for m in map(ZH_LINE.search, lines) if m and m.group(1) == snap]
        if not hit:
            raise Fail(f"{hk[0]} logged no zero-hole punch for {snap} (templateZeroHoles did not reach the capture, "
                       f"or the punch failed): {lines[-1][:240] if lines else 'no template-zero-holes line'}")
        punched, data = int(hit[-1].group(2)), int(hit[-1].group(3))
        if punched <= 0:
            raise Fail(f"{snap}: punched {punched} of {data} data pages; a capture with {ZH_MIB} MiB of zeros in RAM "
                       "has runs to punch")
        alloc = _on(hk, f"stat -c %b /var/platinum/data/snapshot-templates/{snap}/memory-ranges 2>/dev/null || echo missing")
        if not alloc.isdigit():
            raise Fail(f"{snap} has no memory image on {hk[0]}, the host its restore ran on")
        image = int(alloc) * 512
        if image > (data - punched) * 4096 + (1 << 20):
            raise Fail(f"{snap}: memory-ranges allocates {image >> 20} MiB, over the {((data - punched) * 4096) >> 20} "
                       "MiB of data the punch kept: the zero runs were not freed")
        ctx.note(f"{snap}: punched {punched} of {data} data pages; the image allocates {image >> 20} MiB")
        ctx.metric("zero_holes_punched_pages", punched)
        ctx.metric("zero_holes_data_pages", data)
        ctx.metric("zero_holes_image_mib", image >> 20)
        ctx.delete(sid)
    finally:
        try:
            if tid:
                drop_template(ctx, tid)
        finally:
            undo()


# The org override behind a warm fork's memory-keeping stop (flags.sandbox_fork_stop_keeps_memory per org;
# apps/api/src/sandboxStopAdmission.ts). A browser follows flags.fork_stop_keeps_memory instead: this check
# makes no browser.
STOP_KEEPS_FORK_MEMORY = "stopKeepsForkMemory"
KEEP_CYCLES = 2


def _warm_create(ctx, template):
    """A sandbox of `template` that came up from its capture ("via": "restore"): a warm fork. Creates that
    cold-booted while the capture was still being made are deleted, up to BAKE_WAIT_S."""
    t0 = clock()
    cold = 0
    while True:
        sid, sb = create_bare(ctx, template)
        if sb.get("via") == "restore":
            ctx.metric("stateful_cold_spawns_before_warm", cold)
            return sid
        cold += 1
        ctx.delete(sid)
        if clock() - t0 > BAKE_WAIT_S:
            raise Fail(f"no create came up via restore in {BAKE_WAIT_S} s after the template was ready "
                       f"({cold} cold boots): the warm capture was never made")
        time.sleep(20)


# serial: it sets an org override that every stop of the org's warm forks reads, so a neighbour's
# stateful-template stop would change under it.
@check("template.stateful_stop_keeps_memory", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_stop_keeps_memory(ctx):
    """A sandbox created from a stateful template (a warm fork restored from its memory image, not a browser)
    keeps its memory across stop and start when its org has stopKeepsForkMemory: each stop answers
    memory_saved true, each start answers restore "memory", and a counter started through POST /processes
    after the create is still running under the same PID, its count not reset, on the same boot
    (/proc/sys/kernel/random/boot_id). Two cycles: the second re-snapshots a VM that was itself resumed from
    memory. The check sets the override for its own org with the operator key and puts back what it read.
    A stop that saved only the disk on a host whose agent predates keepForkMemory (forkKeepMemoryV) is a
    Skip, not a Fail. Times warm_fork_stop_<n>_ms and warm_fork_start_<n>_ms."""
    from checks_browsers import _memory_not_saved
    from checks_memory_clone import count_now, counter_alive, start_counter
    from checks_restore import _start_waited

    admin = _admin_key(ctx)
    if not admin:
        raise Skip(f"needs the operator credential (meta.admin_key_file) to set {STOP_KEEPS_FORK_MEMORY} for the run's org")
    if ctx.created + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    undo = _org_overrides_on(ctx, admin, (STOP_KEEPS_FORK_MEMORY,))
    name = f"giga-keep-{ctx.run_id.lower()}"[:64]
    tid = None
    try:
        code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
            "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
        }, timeout=120)
        tid = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 202) or not tid:
            raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        sid = _warm_create(ctx, name)
        marker = f"keep-{int(clock() * 1000) % 10_000_000}"
        pid = start_counter(ctx, sid, marker)
        boot = ctx.exec(sid, "cat /proc/sys/kernel/random/boot_id")[0].strip()
        for n in range(1, KEEP_CYCLES + 1):
            before = count_now(ctx, sid, marker)
            t0 = clock()
            code, s, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped&wait_timeout_ms=60000", {},
                                 timeout=240)
            if code not in (200, 202):
                raise Fail(f"stop {n} -> {code}: {str(s)[:160]}")
            ctx.wait_state(sid, {"stopped"}, timeout=300)
            ctx.time(f"warm_fork_stop_{n}_ms", (clock() - t0) * 1000)
            code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
            saved = row.get("memory_saved") if isinstance(row, dict) else None
            if saved is not True:
                _memory_not_saved(ctx, admin, sid, n, saved)
            t0 = clock()
            _, r = _start_waited(ctx, sid)
            ctx.wait_state(sid, {"running"}, timeout=300)
            ctx.time(f"warm_fork_start_{n}_ms", (clock() - t0) * 1000)
            restore = r.get("restore")
            if restore is not None and (restore != "memory" or r.get("ram_restored") is not True):
                raise Fail(f"start {n} answered restore={restore!r} ram_restored={r.get('ram_restored')!r} after a stop "
                           "that saved memory: the resume was not warm")
            count = counter_alive(ctx, sid, marker, pid, f"after start {n}")
            if count < before:
                raise Fail(f"after start {n} the count is {count}, below the {before} it had reached before the stop: it reset")
            now = ctx.exec(sid, "cat /proc/sys/kernel/random/boot_id")[0].strip()
            if now != boot:
                raise Fail(f"after start {n} the guest's boot_id changed ({boot} -> {now}): it booted again")
        ctx.metric("cycles_memory_kept", KEEP_CYCLES)
    finally:
        try:
            if tid:
                drop_template(ctx, tid)
        finally:
            undo()


# templates.page_cache_warm (apps/api seedBaker.ts warmPageCache): a listed template's builder runs its command before
# the capture, and the host keeps the guest page cache (keepPageCache) instead of dropping it, so a clone's first read
# of what the command read comes from the memory image, not its own disk. Two 32 MiB random files: the command reads
# warm.bin only, so in a restored clone warm.bin reads with (almost) no major faults and cold.bin, never read in the
# builder, from its disk. Prod us-east 2026-12-24 (node22-us, cache dropped): a fresh clone's first
# `node -v` took 188 major faults, 74-195 ms; the second, none and 5 ms.
# The probe counts KB read from the guest's block devices (/proc/vmstat pgpgin), not major faults: `cat` reads with
# read(2), whose page-cache misses are never major faults, so the first gate run (fd206ed8e, 2026-12-24) saw cold.bin
# read with 0 faults on every restore and could not tell warm from cold.
PCW_FILE_MB = 32
PCW_WARM_CMD = "cat /opt/giga/warm.bin >/dev/null"
PCW_KEY = "templates.page_cache_warm"
PCW_COLD_MIN_KB = 16 * 1024   # half of the 32 MiB file: it came from disk
PCW_WARM_MAX_KB = 1024        # at most 1 MiB from disk (metadata): it came from the page cache
# awk and cat are run once first so their own pages are not counted; then KB read from disk around each read.
PCW_PROBE = ("awk 1 /dev/null; cat /dev/null; f() { awk '/^pgpgin /{print $2}' /proc/vmstat; }; "
             "a=$(f); cat /opt/giga/warm.bin >/dev/null; b=$(f); cat /opt/giga/cold.bin >/dev/null; c=$(f); "
             "echo PCW $((b - a)) $((c - b))")
PCW_LINE = re.compile(r"PCW (\d+) (\d+)")


def _pcw_set(ctx, admin, value):
    """PUT templates.page_cache_warm; returns the value it replaced."""
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{PCW_KEY}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{PCW_KEY} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _pcw_faults(ctx, sid):
    """(warm.bin KB read from disk, cold.bin KB read from disk) of the first reads in a fresh sandbox."""
    out, _, _ = ctx.exec(sid, PCW_PROBE, timeout_ms=30000, check_rc=False)
    m = PCW_LINE.search(out)
    if not m:
        raise Fail(f"{sid}: the fault probe printed {out[:160]!r}")
    return int(m.group(1)), int(m.group(2))


@check("template.stateful_page_cache_warm", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_page_cache_warm(ctx):
    """A stateful template listed in templates.page_cache_warm by its id, with a command that reads one of two
    32 MiB files: a sandbox restored from its capture reads that file with at most PCW_WARM_MAX_KB from disk
    (from the memory image's page cache), and the other, never read in the builder, with at least
    PCW_COLD_MIN_KB from disk (the probe is live). The setting is put back after. Needs the operator
    credential. Reports page_cache_warm_disk_kb and page_cache_cold_disk_kb."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator credential (meta.admin_key_file) to set templates.page_cache_warm")
    if ctx.created >= ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    name = f"giga-pcw-{ctx.run_id.lower()}"[:64]
    steps = [{"op": "run", "cmd": f"mkdir -p /opt/giga && head -c {PCW_FILE_MB}M /dev/urandom > /opt/giga/warm.bin && "
                                  f"head -c {PCW_FILE_MB}M /dev/urandom > /opt/giga/cold.bin"}]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "steps": steps, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    undo = lambda: None
    try:
        # Listed before the build ends, so the first capture is warm; one made before every control plane read it
        # is re-baked by the seed baker (needsPageCacheRebake), which the loop below waits out.
        old = _pcw_set(ctx, admin, {tid: PCW_WARM_CMD})
        if isinstance(old, dict) and old:
            _pcw_set(ctx, admin, {**old, tid: PCW_WARM_CMD})

        def put_back():
            _pcw_set(ctx, admin, old if isinstance(old, dict) else {})
        undo = put_back
        request_pause(ctx, CONFIG_SETTLE_S)
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        t0 = clock()
        seen = []
        while True:
            sid, sb = create_bare(ctx, name)
            try:
                if sb.get("via") == "restore":
                    warm, cold = _pcw_faults(ctx, sid)
                    seen.append((warm, cold))
                    if cold < PCW_COLD_MIN_KB:
                        raise Fail(f"{sid}: cold.bin read {cold} KB from disk (< {PCW_COLD_MIN_KB}): the probe "
                                   "does not see disk reads, so it cannot tell a warm capture from a cold one")
                    if warm <= PCW_WARM_MAX_KB:
                        break
            finally:
                ctx.delete(sid)
            if clock() - t0 > BAKE_WAIT_S:
                raise Fail(f"no restore read warm.bin from its page cache in {BAKE_WAIT_S} s after the template was "
                           f"ready: (warm, cold) KB read from disk per restored create {seen}")
            time.sleep(20)
        ctx.metric("page_cache_warm_disk_kb", warm)
        ctx.metric("page_cache_cold_disk_kb", cold)
        ctx.metric("page_cache_restores_seen", len(seen))
    finally:
        try:
            drop_template(ctx, tid)
        finally:
            undo()


# A daemon started on its first client, not at boot (infra/templates/docker-on-demand/pt-on-demand): the template's
# entrypoint runs the daemon under pt-on-demand and its capture waits for the socket, so the capture holds only the
# waiting activator and every fork starts the daemon itself when a client first connects. The stand-in daemon does what
# dockerd -H fd:// does (sd_listen_fds: LISTEN_PID is its own PID, the socket is fd 3), so the check needs no Docker
# and no egress: perl-base is in every Debian image (BASE_IMAGE).
OD_SOCK = "/run/giga-od.sock"
OD_STARTED = "/run/giga-od.started"
OD_ACTIVATOR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "infra", "templates",
                            "docker-on-demand", "pt-on-demand")
OD_DAEMON = r"""#!/usr/bin/perl
use strict; use warnings; use Socket;
die "LISTEN_PID=" . ($ENV{LISTEN_PID} // '') . " is not $$\n" unless ($ENV{LISTEN_PID} // '') eq "$$";
die "LISTEN_FDS=" . ($ENV{LISTEN_FDS} // '') . "\n" unless ($ENV{LISTEN_FDS} // '') eq '1';
open(my $m, '>', '%s') or die; print $m "$$\n"; close $m;
open(my $l, '+<&=', 3) or die "fd 3: $!\n";
my $n = 0;
while (accept(my $c, $l)) { $n++; select((select($c), $| = 1)[0]); print $c "pid=$$ fds=$ENV{LISTEN_FDS} n=$n\n"; close $c }
""" % OD_STARTED
OD_ENTRYPOINT = f"exec /usr/local/bin/pt-on-demand --socket {OD_SOCK} -- /usr/local/bin/giga-od-daemon"
# One exec in the fork: the socket, who waits on it, whether the daemon ever ran, then two clients timed.
OD_PROBE = (f"[ -S {OD_SOCK} ] && echo sock=yes || echo sock=no; "
            f"echo before=$(cat {OD_STARTED} 2>/dev/null || echo none); "
            "for p in /proc/[0-9]*; do a=$(tr '\\0' '\\n' < $p/cmdline 2>/dev/null | sed -n 2p); "
            "[ \"$a\" = /usr/local/bin/pt-on-demand ] && echo waiter=${p#/proc/}; done; "
            "C='socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; connect($s, pack_sockaddr_un($ARGV[0])) or die \"connect: $!\\n\"; "
            "my $r = <$s>; chomp $r; print $r'; "
            f"t0=$(date +%s%N); a1=$(perl -MSocket -e \"$C\" {OD_SOCK}); t1=$(date +%s%N); "
            f"a2=$(perl -MSocket -e \"$C\" {OD_SOCK}); "
            "echo \"first=[$a1] first_ms=$(( (t1 - t0) / 1000000 ))\"; echo \"second=[$a2]\"; "
            f"echo after=$(cat {OD_STARTED} 2>/dev/null || echo none)")
OD_FIRST = re.compile(r"first=\[pid=(\d+) fds=1 n=1\] first_ms=(\d+)")


def _od_spec(name):
    """The from-spec body: BASE_IMAGE with pt-on-demand (this repo's file) and the stand-in daemon, captured stateful
    once the socket exists."""
    import base64
    with open(OD_ACTIVATOR, "rb") as f:
        act = base64.b64encode(f.read()).decode()
    return {
        "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
        "steps": [
            {"op": "copy", "content_b64": act, "dst": "/usr/local/bin/pt-on-demand", "mode": "0755"},
            {"op": "copy", "content_b64": base64.b64encode(OD_DAEMON.encode()).decode(),
             "dst": "/usr/local/bin/giga-od-daemon", "mode": "0755"},
        ],
        "entrypoint": OD_ENTRYPOINT,
        "capture_condition": {"cmd": f"test -S {OD_SOCK}", "timeoutSec": 300},
    }


def _od_read(out):
    """The probe's key=value lines as a dict (waiter may repeat: the last wins)."""
    kv = {}
    for ln in out.splitlines():
        k, _, v = ln.partition("=")
        if k in ("sock", "before", "waiter", "second", "after"):
            kv[k] = v.strip()
    return kv


@check("template.stateful_daemon_on_demand", "template", kind="correctness", cost="heavy", needs=("fleet",))
def stateful_daemon_on_demand(ctx):
    """A stateful template whose entrypoint runs its daemon under pt-on-demand (the lean node22 recipe's way of
    starting dockerd, infra/templates/docker-on-demand) and whose capture waits for the socket: a sandbox restored
    from the capture has the socket and the waiting activator but no daemon (the memory image never held one); its
    first client is answered by the daemon, started then, in place, under the activator's PID with LISTEN_FDS=1 and
    LISTEN_PID its own; a second client gets the same daemon. Times daemon_on_demand_first_answer_ms (a client's
    connect to the freshly started daemon's first answer, inside the fork). Needs only what every lane has: a
    from-spec stateful build of BASE_IMAGE (perl-base) and a warm create; no Docker, egress, host access or operator
    key, so it has no Skip of its own."""
    name = f"giga-od-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", _od_spec(name), timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        sid = _warm_create(ctx, name)
        out, _, _ = ctx.exec(sid, OD_PROBE, timeout_ms=60000, check_rc=False)
        kv = _od_read(out)
        if kv.get("sock") != "yes":
            raise Fail(f"{sid}: no socket at {OD_SOCK} in the fork: {out[:300]!r}")
        if kv.get("before") != "none":
            raise Fail(f"{sid}: the daemon ran before any client (pid {kv.get('before')}): the capture held a started "
                       f"daemon, which is what the on-demand recipe exists to keep out of the image")
        waiter = kv.get("waiter")
        if not waiter:
            raise Fail(f"{sid}: no pt-on-demand process waits on {OD_SOCK} in the fork: {out[:300]!r}")
        m = OD_FIRST.search(out)
        if not m:
            raise Fail(f"{sid}: the first client was not answered by the daemon with LISTEN_FDS=1: {out[:400]!r}")
        if m.group(1) != waiter:
            raise Fail(f"{sid}: the daemon answered as pid {m.group(1)}, not the activator's {waiter}: it was not "
                       "exec'd in place (LISTEN_PID would not match)")
        if kv.get("second") != f"[pid={waiter} fds=1 n=2]":
            raise Fail(f"{sid}: the second client was not served by the same daemon: {kv.get('second')!r}")
        if kv.get("after") != waiter:
            raise Fail(f"{sid}: the daemon's start marker reads {kv.get('after')!r}, not {waiter}")
        ctx.metric("daemon_on_demand_first_answer_ms", int(m.group(2)))
        ctx.delete(sid)
    finally:
        drop_template(ctx, tid)
