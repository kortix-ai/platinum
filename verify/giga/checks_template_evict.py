"""Deleting a template while a host is still materializing it (KRTX-4556, flags.template_eviction_serialized).

DELETE /v1/templates/:id queues template.evict on every ready host (templates.ts evictRootfs). A host that
was assembling the same template's rootfs at that moment (POST /v1/templates/:id/materialize, the publish
prewarm, a create) had the directory unlinked under its writer: the materialization failed
"cas.materialize rename ... no such file or directory" and was retried under a new command id, and the
eviction could fail "directory not empty". Platinum Dev, 2026-11-07..09: the giga-spec, giga-ctx and
giga-patch templates, each deleted while a prewarm materialized it. With the flag on, a host leaves a
directory a materialization is writing until that writer is done, then moves it to vms-trash for the
trash worker (host-agent template_evict.go, internal/cas/evict.go).

template.delete_during_materialize builds a template with from-patch. A patch is assembled in a work
directory that is removed after the upload (host-agent template_patch.go), so no host holds the new
template's rootfs and its first materialization is cold on every host. The check asks for that
materialization, DELETEs the template while it runs, and reads both host commands with the operator key.
It turns the flag on for its run (and puts the value it read back), so it always tests the new path.
"""
from __future__ import annotations

import datetime
import gzip
import os
import re
import threading
import time

import core
import gutil as g
from core import Fail, Skip, check, clock
from checks_deep_template import drop_template, presign, raise_bad, shared_template, upload_presigned, wait_template

FLAG = "flags.template_eviction_serialized"
CONFIG_REFRESH_S = 25   # config.ts REFRESH_MS is 20 s: every control-plane process has read a PUT after it
PATCH_MB = 128          # random bytes patched in: chunks only object storage holds, so the host fetches them
# Seconds from the materialize request to the DELETE, one per attempt. The host takes the command within
# milliseconds and holds the directory from its first chunk fetch to the publication rename; a host that
# already holds the base chunks assembles 1 GiB in about a second, so each attempt that missed sends sooner.
DELETE_AFTER_S = (0.5, 0.25, 0.1)
SETTLE_S = 300          # both commands end: a busy eviction waits up to 100 s per attempt, 2 attempts
OPS = ("template.materialize", "template.evict")
# What main's eviction did to a writer: the publication rename lost its temp file, or the unlink lost to a
# file the writer created after the listing.
RACE = re.compile(r"no such file or directory|directory not empty", re.I)


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _ts(s):
    """An API timestamp as epoch seconds, or None."""
    if not s:
        return None
    try:
        return datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


class _Flag:
    """The flag as read, turned on for the check, and put back by restore()."""

    def __init__(self, ctx, admin):
        self.ctx, self.admin = ctx, admin
        code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
        rows = ({r.get("key"): r for r in (b.get("config") or []) if isinstance(r, dict)}
                if code == 200 and isinstance(b, dict) else None)
        if rows is None:
            raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
        if FLAG not in rows:
            raise Fail(f"{FLAG} is not a config key on this control plane: it predates serialized template eviction")
        row = rows[FLAG]
        self.was_on = row.get("value") is True
        self.stored = row.get("value") if row.get("source") == "db" else None
        self.touched = False

    def on(self):
        if self.was_on:
            return False
        self.touched = True
        code, b, _ = self.ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, timeout=30, retry_503=False,
                                  headers=_as(self.admin))
        if code != 200:
            raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {code}: {str(b)[:160]}")
        return True

    def restore(self):
        """The value as read, back; the problem as a string instead of raising, so a failure it follows stays visible."""
        if not self.touched:
            return None
        if self.stored is None:
            code, b, _ = self.ctx.req("DELETE", f"/internal/admin/config/{FLAG}", timeout=30, retry_503=False,
                                      headers=_as(self.admin))
        else:
            code, b, _ = self.ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": self.stored}, timeout=30,
                                      retry_503=False, headers=_as(self.admin))
        return None if code == 200 else f"restoring {FLAG} -> {code}: {str(b)[:160]}"


def patched_template(ctx, src, name):
    """A ready from-patch template of src that no host holds yet; its id."""
    blob = os.urandom(PATCH_MB * 1048576)
    key, url = presign(ctx)
    upload_presigned(ctx, url, gzip.compress(blob, compresslevel=1))  # the host gunzips each patch file
    body = {"name": name, "source_template_name": src,
            "files": [{"s3_key": key, "guest_path": "/opt/giga-evict.bin", "mode": 0o100644}]}
    for _ in range(30):  # a fresh source is chunked to object storage just after it turns ready
        code, b, _ = ctx.req("POST", "/v1/templates/from-patch", body, timeout=120)
        if not (code == 409 and (b or {}).get("code") == "source_not_chunked"):
            break
        time.sleep(10)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-patch -> {code}: {str(b)[:200]}")
    t0 = clock()
    st = wait_template(ctx, tid, 900)
    ctx.time("patch_build", (clock() - t0) * 1000)
    if st != "ready":
        drop_template(ctx, tid)
        raise Fail(f"from-patch {name} ended {st}")
    return tid


def delete_while_materializing(ctx, tid, delay_s, before_delete=None):
    """POST /materialize, then DELETE the template while that request still waits on the host. What the
    caller saw: {"materialize": (code, body), "materialize_ms", "delete": (code, body), "during": bool,
    "why", "before": before_delete()'s value, taken just before the DELETE}. during is False when the
    materialization had already ended before the delete could be sent."""
    for _ in range(12):
        box = {}

        def ask():
            t = clock()
            code, b, _ = ctx.req("POST", f"/v1/templates/{tid}/materialize", {}, timeout=60, retry_503=False)
            box.update(answer=(code, b), ms=(clock() - t) * 1000)

        th = threading.Thread(target=ask, daemon=True)
        th.start()
        th.join(delay_s)
        if "answer" in box and box["answer"][0] == 409 and (box["answer"][1] or {}).get("code") == "template_not_chunked":
            time.sleep(5)  # ready a moment before its manifest is recorded; nothing was queued
            continue
        break
    early = box.get("answer")
    if early and not (early[0] == 202 and (early[1] or {}).get("status") == "in_progress"):
        code, b = early
        return {"materialize": early, "materialize_ms": box["ms"], "delete": None, "during": False, "before": None,
                "why": f"materialize answered {code} {(b or {}).get('status') or str(b)[:80]} in {box['ms']:.0f} ms, before the delete"}
    before = before_delete() if before_delete else None
    t = clock()
    dcode, db, _ = ctx.req("DELETE", f"/v1/templates/{tid}", timeout=60, retry_503=False)
    ctx.time("delete_answer", (clock() - t) * 1000)
    th.join(70)
    if "answer" not in box:
        raise Fail(f"POST /v1/templates/{tid}/materialize did not answer in 70 s")
    return {"materialize": box["answer"], "materialize_ms": box["ms"], "delete": (dcode, db), "during": True,
            "before": before, "why": ""}


def _commands(ctx, admin, q, limit=200):
    """GET /internal/admin/commands.json?q= (matches op, host id, sandbox id or error), newest first."""
    code, b, _ = ctx.req("GET", f"/internal/admin/commands.json?q={g.q(q)}&limit={limit}", timeout=30, retry_503=False,
                         headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/commands.json?q={q} -> {code}: {str(b)[:160]}")
    return [r for r in b.get("rows") or [] if isinstance(r, dict)]


def _events(ctx, admin, host):
    code, b, _ = ctx.req("GET", f"/internal/admin/hosts/{g.q(host)}/events?since_hours=1&limit=500", timeout=30,
                         retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, list):
        raise Fail(f"GET /internal/admin/hosts/{host}/events -> {code}: {str(b)[:160]}")
    return [e for e in b if isinstance(e, dict)]


def materialize_row(rows, events, command_id):
    """The row of the materialization command_id names, followed through a retry's new id."""
    ids = {command_id}
    for e in sorted(events, key=lambda e: str(e.get("ts"))):
        c = e.get("context") or {}
        if e.get("kind") == "cmd_retry" and c.get("retriedFrom") in ids and c.get("commandId"):
            ids.add(c["commandId"])
    mine = [r for r in rows if r.get("id") in ids and r.get("op") == "template.materialize"]
    return max(mine, key=lambda r: str(r.get("createdAt"))) if mine else None


def evictions(rows, before, mat):
    """The delete's template.evict rows on this host: enqueued after the materialization, and not among
    the evictions that existed just before the DELETE (a retry's row takes a new id, so it counts too)."""
    t0 = _ts((mat or {}).get("createdAt"))
    if t0 is None:
        return []
    return [r for r in rows if r.get("op") == "template.evict" and r.get("id") not in before
            and (_ts(r.get("createdAt")) or 0) >= t0]


def race_events(events, since):
    """Host events since `since` (epoch s) where a materialization or an eviction lost to the race."""
    out = []
    for e in events:
        c = e.get("context") or {}
        if c.get("op") not in OPS or (_ts(e.get("ts")) or 0) < since:
            continue
        text = str(c.get("reason") or c.get("errorMessage") or e.get("message") or "")
        if RACE.search(text):
            out.append(f"{e.get('kind')} {c.get('op')}: {text[:300]}")
    return out


def settled(mat, evicts):
    return bool(mat) and mat.get("status") in ("done", "failed") and bool(evicts) \
        and all(r.get("status") in ("done", "failed") for r in evicts)


def judge(seen, mat, evicts, races):
    """(overlap, problems): whether the delete's eviction reached the host while the materialization ran
    (picked between its pick and its finish, or a host event shows they collided), and what went wrong if
    it did. seen is delete_while_materializing's answer."""
    picked, finished = _ts((mat or {}).get("pickedAt")), _ts((mat or {}).get("finishedAt"))
    during = [r for r in evicts if picked is not None and finished is not None
              and picked <= (_ts(r.get("pickedAt")) or -1) <= finished]
    overlap = bool(races) or bool(during)
    if not overlap:
        return False, []
    problems = list(races)
    code, b = seen["materialize"]
    if code == 502 or (b or {}).get("status") == "failed":
        problems.append(f"the materialization the caller asked for answered {code}: {str(b)[:200]}")
    dcode, db = seen["delete"] or (None, None)
    if dcode != 200 or (db or {}).get("state") != "deprecated":
        problems.append(f"DELETE /v1/templates/:id -> {dcode}: {str(db)[:160]}")
    if not mat or mat.get("status") != "done":
        problems.append(f"the materialization ended {(mat or {}).get('status')} after {(mat or {}).get('attempts')} "
                        f"retries: {str((mat or {}).get('errorMessage'))[:160]}")
    for r in evicts:
        if r.get("status") != "done":
            problems.append(f"the eviction {r.get('id')} ended {r.get('status')}: {str(r.get('errorMessage'))[:160]}")
    # Not asserted: which of the two reports reaches the API first. A serialized eviction proceeds as soon
    # as the writer leaves its directory, which can be before the materialization posts its result.
    return True, problems


def attempt(ctx, admin, src, name, delay_s):
    """One template: built, materialized, deleted mid-materialization, both host commands read back."""
    tid = patched_template(ctx, src, name)
    seen = None
    try:
        seen = delete_while_materializing(
            ctx, tid, delay_s, before_delete=lambda: {r.get("id") for r in _commands(ctx, admin, "template.evict", 500)})
    finally:
        if not (seen and seen["delete"] and seen["delete"][0] == 200):
            drop_template(ctx, tid)
    if not seen["during"]:
        return {"overlap": False, "why": seen["why"]}
    code, b = seen["materialize"]
    host, cmd = (b or {}).get("host_id"), (b or {}).get("command_id")
    if not host or not cmd:  # the DELETE reached the API before the materialization was queued
        return {"overlap": False, "why": f"materialize answered {code} {str(b)[:120]} after the delete: nothing was queued"}
    end = time.time() + SETTLE_S
    while True:
        rows = [r for r in _commands(ctx, admin, host) if r.get("hostId") == host]
        events = _events(ctx, admin, host)
        mat = materialize_row(rows, events, cmd)
        evicts = evictions(rows, seen["before"], mat)
        if settled(mat, evicts) or time.time() > end:
            break
        time.sleep(3)
    if not settled(mat, evicts):
        raise Fail(f"host {host}: the materialization {cmd} and the delete's eviction did not end in {SETTLE_S}s "
                   f"(materialize {(mat or {}).get('status')}, evictions {[r.get('status') for r in evicts]})")
    races = race_events(events, (_ts(mat.get("createdAt")) or 0) - 1)
    overlap, problems = judge(seen, mat, evicts, races)
    picked, finished = _ts(mat.get("pickedAt")), _ts(mat.get("finishedAt"))
    if picked is not None and finished is not None:
        ctx.time("host_materialize", (finished - picked) * 1000)
    for r in evicts:
        a, z = _ts(r.get("pickedAt")), _ts(r.get("finishedAt"))
        if a is not None and z is not None:
            ctx.time("host_evict", (z - a) * 1000)  # a serialized eviction includes its wait for the writer
    if (mat.get("attempts") or 0) and not races:
        ctx.note(f"the materialization was retried {mat.get('attempts')} time(s) for another reason: "
                 f"{str(mat.get('errorMessage'))[:200]}")
    if not overlap:
        return {"overlap": False, "why": f"host {host} picked the eviction outside the materialization "
                                          f"({[r.get('pickedAt') for r in evicts]} vs {mat.get('pickedAt')}..{mat.get('finishedAt')})"}
    return {"overlap": True, "problems": problems, "host": host}


@check("template.delete_during_materialize", "template", cost="heavy", needs=("fleet",))
def delete_during_materialize(ctx):
    """DELETE a template while a host is still materializing it (POST /v1/templates/:id/materialize on a
    from-patch template no host holds, the delete sent once the host is writing). With
    flags.template_eviction_serialized on (set by the check with the operator key, then put back): the
    caller's materialization never answers 502; on that host the materialization and the delete's
    eviction both end done, and no host event says either one lost to the other (rename ... no such file
    or directory, directory not empty). An attempt where the eviction reached the host outside the
    materialization's run proves nothing and is repeated, sooner; three such attempts fail the check."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip(f"needs the operator key (meta.admin_key_file): it turns {FLAG} on and reads host commands")
    flag = _Flag(ctx, admin)
    err = None
    try:
        if flag.on():
            core.request_pause(ctx, CONFIG_REFRESH_S)
        _, src = shared_template(ctx)
        whys = []
        for i, delay_s in enumerate(DELETE_AFTER_S):
            got = attempt(ctx, admin, src, f"giga-evict-{ctx.run_id.lower()}"[:60] + f"-{i}", delay_s)
            if got["overlap"]:
                ctx.metric("overlap_attempt", i + 1)
                raise_bad(got["problems"], f"host {got['host']}: ")
                return
            whys.append(got["why"])
            ctx.note(f"attempt {i + 1}: {got['why']}")
        raise Fail(f"in {len(DELETE_AFTER_S)} attempts no eviction reached a host while it was materializing: {'; '.join(whys)[:900]}")
    except BaseException as e:
        err = e
        raise
    finally:
        with ctx.cleanup_phase():
            problem = flag.restore()
        if problem and err is None:
            raise Fail(problem)
        if problem:
            ctx.note(problem)
