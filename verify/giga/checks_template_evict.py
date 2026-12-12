"""Deleting a template while a host is still materializing it (KRTX-4556, flags.template_eviction_serialized).

DELETE /v1/templates/:id queues template.evict on every ready host (templates.ts evictRootfs). A host that
was assembling the same template's rootfs at that moment (POST /v1/templates/:id/materialize, the publish
prewarm, a create) had the directory unlinked under its writer: the materialization failed
"cas.materialize rename ... no such file or directory" and was retried under a new command id, and the
eviction could fail "directory not empty". Platinum Dev, 2026-11-07..09: the giga-spec, giga-ctx and
giga-patch templates, each deleted while a prewarm materialized it. With the flag on, a host leaves a
directory a materialization is writing until that writer is done, then moves it to vms-trash for the
trash worker (host-agent template_evict.go, internal/cas/evict.go). Such an eviction reports how long it
waited, and the control plane records that as a template_evict_deferred host event naming the command, after the
completion has committed and without waiting for it (hosts.ts): the check reads the host's events again until they
say the two met, EVENT_GRACE_S at most after both commands ended.

template.delete_during_materialize builds a template with from-patch. A patch is assembled in a work
directory that is removed after the upload (host-agent template_patch.go), so no host holds the new
template's rootfs and its first materialization is cold on every host, unless the template's
volume.gateway.mkrootfs already assembled it on the host the materialization lands on (gate effc832a8, 2026-12-11:
two of eight attempts answered in 3 ms, a miss). Publish prewarm would assemble it on every host first, so the
check turns templatePublishPrewarm off for its org. It then asks for that
materialization and DELETEs the template while it runs, with the flag on from its first DELETE until the
check ends (it runs alone, and only evictions read the flag; one config refresh, not one per attempt). An attempt
counts only when the host says the two met: the delete's own eviction was deferred, or a command of the two
lost the race. Everything it changes is put back as it was read.
"""
from __future__ import annotations

import datetime
import gzip
import math
import os
import re
import threading
import time

import core
import gutil as g
from core import Fail, Skip, check, clock
from checks_deep_template import drop_template, presign, raise_bad, shared_template, upload_presigned, wait_template

FLAG = "flags.template_eviction_serialized"
OVERRIDES = "limits.org_overrides"
PREWARM = "templatePublishPrewarm"
CONFIG_REFRESH_S = 25   # config.ts REFRESH_MS is 20 s: every control-plane process has read a change after it
PATCH_MB = 128          # random bytes patched in: chunks only object storage holds, so the host fetches them
# The host holds the directory only while it writes (tens of ms for 128 MiB on the lane, gates of 2026-12-07). A miss
# whose materialization ran shorter than MIN_WINDOW_S makes the next template's patch larger, up to MAX_PATCH_MB, so
# the next window is wide enough to aim at.
MIN_WINDOW_S, MAX_PATCH_MB = 0.3, 512
# Seconds from the materialize request to the DELETE. The host registers its writer after it takes its
# heavy-op slot and checks the cache, and holds the directory until the publication rename; an attempt that
# came too late halves the delay, one that came too early doubles it. A miss with the host's own times aims the next
# DELETE instead (next_delay).
FIRST_DELAY_S, MIN_DELAY_S, MAX_DELAY_S = 0.5, 0.01, 8.0
# An aim within this share of the bracket's width of one of its ends goes to the bracket's middle (step).
BRACKET_MARGIN = 0.15
ATTEMPTS = 8
BUDGET_S = 1500         # no attempt starts after this; the whole check stays well under a run's wall cap
BUILD_S = 600
SETTLE_S = 240          # both commands end: a deferred eviction waits up to 100 s per attempt, 2 attempts
# The control plane writes template_evict_deferred (and a lost race's cmd_failed) after the completion commits,
# fire-and-forget (hosts.ts): 37..56 ms after the eviction's finishedAt for all 49 deferrals on the lane, 2026-12-09..11.
# A deferred eviction ends at its first look (every 100 ms) after the writer is done, just as the check has the
# materialization's answer and looks: it read the events, then the rows, saw both rows done with events read before
# the deferral was written, and stopped looking. Every gate that failed "no attempt met a writer" in those days
# (8ee7721de, 4e779c5be, 776252959, e7aed26c4, bc6b03190, effc832a8) had 2 to 5 recorded deferrals it never read.
# After both commands end, the events are read again every EVENT_POLL_S until they say the two met, for
# EVENT_GRACE_S at most; an attempt they still say nothing about is a miss.
EVENT_GRACE_S, EVENT_POLL_S = 5.0, 1.0
SETTLE_POLL_S = 3       # between looks while a command of the two has not ended
RACE_KINDS = ("cmd_retry", "cmd_failed", "cmd_failed_benign")
# What main's eviction did to a writer: the publication rename (or a later write) lost its file, or the
# unlink lost to a file the writer created after the listing.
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


class _Settings:
    """The flag and the run org's templatePublishPrewarm, as read before any change; restore() puts back
    only what this check changed."""

    def __init__(self, ctx, admin):
        self.ctx, self.h = ctx, _as(admin)
        code, me, _ = ctx.req("GET", "/v1/me")
        self.org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
        if not self.org:
            raise Fail(f"GET /v1/me -> {code}: named no orgId")
        code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=self.h)
        rows = ({r.get("key"): r for r in (b.get("config") or []) if isinstance(r, dict)}
                if code == 200 and isinstance(b, dict) else None)
        if rows is None:
            raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
        if FLAG not in rows:
            raise Fail(f"{FLAG} is not a config key on this control plane: it predates serialized template eviction")
        flag = rows[FLAG]
        self.flag_was_on = flag.get("value") is True
        self.flag_stored = flag.get("value") if flag.get("source") == "db" else None
        entry = ((rows.get(OVERRIDES) or {}).get("value") or {}).get(self.org) or {}
        self.prewarm_had, self.prewarm_old = PREWARM in entry, entry.get(PREWARM)
        self.flag_touched = self.prewarm_touched = False

    def prewarm_off(self):
        """True when this changed anything (a refresh must pass before a template is published)."""
        if self.prewarm_had and self.prewarm_old is False:
            return False
        self.prewarm_touched = True
        self._patch({"set": {PREWARM: False}})
        return True

    def flag_on(self):
        """True when this changed anything (a refresh must pass before the DELETE). Once this check has turned
        the flag on it stays on until restore(), so later attempts change nothing and wait for nothing."""
        if self.flag_was_on or self.flag_touched:
            return False
        self.flag_touched = True
        code, b, _ = self.ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, timeout=30,
                                  retry_503=False, headers=self.h)
        if code != 200:
            raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {code}: {str(b)[:160]}")
        return True

    def flag_back(self):
        """The flag as read; the problem as a string instead of raising."""
        if not self.flag_touched:
            return None
        if self.flag_stored is None:
            code, b, _ = self.ctx.req("DELETE", f"/internal/admin/config/{FLAG}", timeout=30, retry_503=False,
                                      headers=self.h)
        else:
            code, b, _ = self.ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": self.flag_stored},
                                      timeout=30, retry_503=False, headers=self.h)
        if code != 200:
            return f"restoring {FLAG} -> {code}: {str(b)[:160]}"
        self.flag_touched = False
        return None

    def restore(self):
        """Every value this changed, back as read; the problems as strings."""
        problems = [p for p in (self.flag_back(),) if p]
        if self.prewarm_touched:
            try:
                self._patch({"set": {PREWARM: self.prewarm_old}} if self.prewarm_had else {"unset": [PREWARM]})
                self.prewarm_touched = False
            except Fail as e:
                problems.append(str(e))
        return problems

    def _patch(self, body):
        code, b, _ = self.ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(self.org)}", body, timeout=30,
                                  retry_503=False, headers=self.h)
        if code != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{self.org} {body} -> {code}: {str(b)[:200]}")


def patched_template(ctx, src, name, patch_mb=None):
    """A ready from-patch template of src that no host holds yet; its id. Deleted on every other end."""
    blob = os.urandom((PATCH_MB if patch_mb is None else patch_mb) * 1048576)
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
    st = None
    try:
        st = wait_template(ctx, tid, BUILD_S)
    finally:
        if st != "ready":  # failed, deprecated, or the wait itself gave up: nothing of it may stay
            drop_template(ctx, tid)
    ctx.time("patch_build", (clock() - t0) * 1000)
    if st != "ready":
        raise Fail(f"from-patch {name} ended {st}")
    return tid


def _rows(ctx, admin, op):
    """The newest 500 host commands of one op (GET /internal/admin/commands.json?q=<op>)."""
    code, b, _ = ctx.req("GET", f"/internal/admin/commands.json?q={g.q(op)}&limit=500", timeout=30, retry_503=False,
                         headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/commands.json?q={op} -> {code}: {str(b)[:160]}")
    return [r for r in b.get("rows") or [] if isinstance(r, dict) and r.get("op") == op]


def _events(ctx, admin, host):
    code, b, _ = ctx.req("GET", f"/internal/admin/hosts/{g.q(host)}/events?since_hours=1&limit=500", timeout=30,
                         retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, list):
        raise Fail(f"GET /internal/admin/hosts/{host}/events -> {code}: {str(b)[:160]}")
    return [e for e in b if isinstance(e, dict)]


def delete_while_materializing(ctx, tid, delay_s, evict_ids):
    """POST /materialize, then DELETE the template while that request still waits on the host. What the
    caller saw: {"materialize": (code, body), "materialize_ms", "delete": (code, body) or None, "evicts":
    the template.evict ids the DELETE added (evict_ids() before the materialization and after the DELETE)}."""
    # Taken before the materialization starts, so the query's own latency is not added to delay_s. The POST
    # queues no eviction and the check runs serially: the difference after the DELETE is the DELETE's.
    before = evict_ids()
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
        return {"materialize": early, "materialize_ms": box["ms"], "delete": None, "evicts": set()}
    t = clock()
    dcode, db, _ = ctx.req("DELETE", f"/v1/templates/{tid}", timeout=60, retry_503=False)
    ctx.time("delete_answer", (clock() - t) * 1000)
    after = evict_ids()  # the DELETE answers after it has queued every host's eviction (templates.ts)
    th.join(70)
    if "answer" not in box:
        raise Fail(f"POST /v1/templates/{tid}/materialize did not answer in 70 s")
    return {"materialize": box["answer"], "materialize_ms": box["ms"], "delete": (dcode, db), "evicts": after - before}


def lineage(ids, events):
    """ids followed through every retry (a retried command is rewritten under a new id: cmd_retry names both)."""
    ids = set(ids)
    for e in sorted(events, key=lambda e: str(e.get("ts"))):
        c = e.get("context") or {}
        if e.get("kind") == "cmd_retry" and c.get("retriedFrom") in ids and c.get("commandId"):
            ids.add(c["commandId"])
    return ids


def newest(rows, ids):
    mine = [r for r in rows if r.get("id") in ids]
    return max(mine, key=lambda r: str(r.get("createdAt"))) if mine else None


def race_events(events, ids):
    """Host events of these commands where one lost the race to the other."""
    out = []
    for e in events:
        c = e.get("context") or {}
        if e.get("kind") not in RACE_KINDS or not ({c.get("commandId"), c.get("retriedFrom")} & ids):
            continue
        text = str(c.get("reason") or c.get("errorMessage") or e.get("message") or "")
        if RACE.search(text):
            out.append(f"{e.get('kind')} {c.get('op')}: {text[:300]}")
    return out


def deferrals(events, ids):
    """template_evict_deferred events of these evictions: the host held the eviction behind a writer."""
    return [e for e in events if e.get("kind") == "template_evict_deferred"
            and (e.get("context") or {}).get("commandId") in ids]


def settled(rows):
    return bool(rows) and all(r and r.get("status") in ("done", "failed") for r in rows)


def judge(seen, mat, evicts, races, deferred):
    """(exercised, problems). Exercised: the host says the delete's eviction met the writer (it was deferred,
    or one of the two commands lost the race). Problems: what went wrong when it did."""
    if not races and not deferred:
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
                        f"attempt(s): {str((mat or {}).get('errorMessage'))[:160]}")
    for r in evicts:
        if r.get("status") != "done":
            problems.append(f"the eviction {r.get('id')} ended {r.get('status')}: {str(r.get('errorMessage'))[:160]}")
    return True, problems


def miss(seen, mat, evicts):
    """Why an attempt proved nothing, and whether the next DELETE goes sooner (-1) or later (+1)."""
    code, b = seen["materialize"]
    if seen["delete"] is None:
        return f"materialize answered {code} {(b or {}).get('status') or str(b)[:80]} before the delete", -1
    if not evicts:
        return "the DELETE queued no eviction on the materializing host", -1
    picked, finished = _ts((mat or {}).get("pickedAt")), _ts((mat or {}).get("finishedAt"))
    ev = min((_ts(r.get("pickedAt")) or 0) for r in evicts)
    why = f"eviction picked {ev:.3f}, materialization ran {picked}..{finished}, no deferral or race"
    if picked is None or finished is None:
        return why, -1
    return why, (-1 if ev >= (picked + finished) / 2 else 1)


def aim(mat, evicts):
    """From the host's own times of a missed attempt: (how far, in s, the eviction was picked after the middle of the
    materialization; how long the materialization ran). (None, None) without both times."""
    picked, finished = _ts((mat or {}).get("pickedAt")), _ts((mat or {}).get("finishedAt"))
    evs = [_ts(r.get("pickedAt")) for r in evicts or []]
    evs = [e for e in evs if e is not None]
    if picked is None or finished is None or not evs:
        return None, None
    return min(evs) - (picked + finished) / 2, max(0.0, finished - picked)


def next_delay(delay_s, got):
    """Seconds from the next materialize request to its DELETE. A miss with the host's times moves the DELETE by how
    far its eviction landed from the middle of the materialization; one whose materialization answered before the
    DELETE goes at half that answer time; any other doubles (too early) or halves (too late)."""
    if got.get("offset_s") is not None:
        d = delay_s - got["offset_s"]
    elif got.get("answer_s") is not None and got["dir"] < 0:
        d = min(delay_s * 0.5, got["answer_s"] * 0.5)
    else:
        d = delay_s * (2.0 if got["dir"] > 0 else 0.5)
    return round(min(MAX_DELAY_S, max(MIN_DELAY_S, d)), 4)


def step(delay_s, got, lo, hi):
    """The next DELETE's delay after a miss, and the bracket it now lies in: (delay, lo, hi). lo is the latest delay
    that came too early, hi the latest that came too late. next_delay's aim (the host's times, or halving and
    doubling) goes where it says while that is well inside the bracket; an aim at or near one of its ends goes to its
    middle instead. Gate bc9c001b5 (2026-12-08): the window ran 0.19..0.25 s, and the aim swung between 0.18 (the
    DELETE beat the enqueue) and 0.36 (the eviction after the writer) for all 8 attempts. Ends that cross (jitter)
    drop the older one."""
    if got["dir"] > 0:
        lo = delay_s
        if hi is not None and hi <= lo:
            hi = None
    elif got["dir"] < 0:
        hi = delay_s
        if lo is not None and lo >= hi:
            lo = None
    d = next_delay(delay_s, got)
    if lo is not None and hi is not None:
        margin = (hi - lo) * BRACKET_MARGIN
        if not (lo + margin < d < hi - margin):
            d = round((lo + hi) / 2, 4)
    return d, lo, hi


def next_patch_mb(patch_mb, window_s):
    """The next template's patch size: grown so its materialization lasts MIN_WINDOW_S when the last one ran
    shorter, never past MAX_PATCH_MB, never shrunk."""
    if window_s is None or window_s >= MIN_WINDOW_S or patch_mb <= 0:
        return patch_mb
    return min(MAX_PATCH_MB, max(patch_mb, math.ceil(round(patch_mb * MIN_WINDOW_S / max(window_s, 0.01), 6))))


def attempt(ctx, admin, settings, src, name, delay_s, patch_mb=None):
    """One template: built, materialized, deleted while the host writes it with the flag on, both host
    commands and their events read back. The flag stays on from the first attempt to the check's restore():
    each turn-on costs a config refresh (CONFIG_REFRESH_S), and the gate of 2026-12-09 paid six of them (363 s,
    the gate's last serial check). The check runs alone (giga.py serial_plan); evictions and the heartbeat's
    orphan-template reap read the flag, and with it on that reap only defers a directory a writer holds."""
    tid = patched_template(ctx, src, name, patch_mb)
    seen = None
    try:
        if settings.flag_on():
            core.request_pause(ctx, CONFIG_REFRESH_S)
        seen = delete_while_materializing(ctx, tid, delay_s, lambda: {r.get("id") for r in _rows(ctx, admin, "template.evict")})
    finally:
        if not (seen and seen["delete"] and seen["delete"][0] == 200):
            drop_template(ctx, tid)
    code, b = seen["materialize"]
    host, cmd = (b or {}).get("host_id"), (b or {}).get("command_id")
    if seen["delete"] is not None and (not host or not cmd):  # the DELETE reached the API before the enqueue
        return {"exercised": False, "why": f"materialize answered {code} {str(b)[:120]} after the delete: nothing was queued", "dir": 1}
    if seen["delete"] is None:
        why, d = miss(seen, None, [])
        return {"exercised": False, "why": why, "dir": d, "answer_s": (seen.get("materialize_ms") or 0) / 1000 or None}

    def look():
        """The host's events, then both commands' rows, read once."""
        events = _events(ctx, admin, host)
        mat_ids = lineage({cmd}, events)
        mat = newest(_rows(ctx, admin, "template.materialize"), mat_ids)
        ev_rows = _rows(ctx, admin, "template.evict")
        # Each eviction the DELETE queued, followed through its retries first, then kept when its row is on the
        # materializing host. A retry rewrites the row under a new id and writes the cmd_retry event that names both
        # after that (hosts.ts): until the event is read, the eviction has no row ("lost"), and has not ended.
        found = [(c, newest(ev_rows, c)) for c in (lineage({i}, events) for i in seen["evicts"])]
        mine = [(c, r) for c, r in found if r and r.get("hostId") == host]
        ev_ids = set().union(*(c for c, _ in mine))
        evicts = [r for _, r in mine]
        lost = sum(1 for _, r in found if not r)
        return {"mat": mat, "evicts": evicts, "lost": lost,
                "ended": settled([mat] + evicts) and not lost,
                "races": race_events(events, mat_ids | ev_ids), "deferred": deferrals(events, ev_ids)}

    end, quiet_until, o = time.time() + SETTLE_S, None, look()
    while True:
        if o["ended"]:
            # Both ended. Whether they met is written after the completions (EVENT_GRACE_S), and these events were
            # read before the rows: they are read again until they say so; after the grace, nothing said is a miss.
            if o["races"] or o["deferred"] or not o["evicts"]:
                break
            if quiet_until is None:
                quiet_until = time.time() + EVENT_GRACE_S
            elif time.time() >= quiet_until:
                break
            time.sleep(EVENT_POLL_S)
            try:
                o = look()
            except Fail as e:  # the commands have ended: one refused read in the grace is no answer yet
                ctx.note(f"a read in the event grace was refused, the last kept: {str(e)[:160]}")
            continue
        quiet_until = None
        if time.time() > end:
            break
        time.sleep(SETTLE_POLL_S)
        o = look()
    mat, evicts, races, deferred = o["mat"], o["evicts"], o["races"], o["deferred"]
    if not o["ended"]:
        lost = f", {o['lost']} with no row" if o["lost"] else ""
        raise Fail(f"host {host}: the materialization {cmd} and the delete's eviction did not end in {SETTLE_S}s "
                   f"(materialize {(mat or {}).get('status')}, evictions {[r.get('status') for r in evicts]}{lost})")
    if not evicts:
        why, d = miss(seen, mat, [])
        return {"exercised": False, "why": why, "dir": d}
    for e in deferred:
        ctx.time("evict_deferred", float((e.get("context") or {}).get("deferredMs") or 0))
    picked, finished = _ts(mat.get("pickedAt")), _ts(mat.get("finishedAt"))
    if picked is not None and finished is not None:
        ctx.time("host_materialize", (finished - picked) * 1000)
    # attempts counts the command's runs: hosts.ts adds one at each completion, the reaper one at each re-queue, and a
    # retry carries it to the new row. 1 ran once. A done row keeps no error; the cmd_retry event says why.
    if (mat.get("attempts") or 0) > 1 and not races:
        ctx.note(f"the materialization ran {mat.get('attempts')} times, retried for another reason"
                 + (f": {str(mat.get('errorMessage'))[:200]}" if mat.get("errorMessage") else ""))
    exercised, problems = judge(seen, mat, evicts, races, deferred)
    if not exercised:
        why, d = miss(seen, mat, evicts)
        offset_s, window_s = aim(mat, evicts)
        return {"exercised": False, "why": why, "dir": d, "offset_s": offset_s, "window_s": window_s}
    return {"exercised": True, "problems": problems, "host": host}


@check("template.delete_during_materialize", "template", cost="heavy", serial=True, needs=("fleet",))
def delete_during_materialize(ctx):
    """DELETE a template while a host is materializing it (POST /v1/templates/:id/materialize on a from-patch
    template no host holds; templatePublishPrewarm off for the check's org), with
    flags.template_eviction_serialized on from the first DELETE to the end (set with the operator key, then put
    back; a put-back that fails fails the check, also after a skip). The
    host must say the two met: a template_evict_deferred event for the delete's own eviction, or a retry or
    failure of either command that lost the race. Then the caller's materialization did not answer 502, the
    materialization and the eviction both ended done, and no event of the two says rename ... no such file or
    directory or directory not empty. An attempt the host does not report as a meeting is repeated with the
    DELETE sent sooner or later; ATTEMPTS such attempts, or the time budget, fail the check. The host's events are
    read again after both commands end until they say the two met, EVENT_GRACE_S at most: the control plane writes
    them after the completion."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip(f"needs the operator key (meta.admin_key_file): it turns {FLAG} on and reads host commands")
    settings = _Settings(ctx, admin)
    err = None
    t0 = time.time()
    try:
        if settings.prewarm_off():
            core.request_pause(ctx, CONFIG_REFRESH_S)
        _, src = shared_template(ctx)
        whys, delay_s, patch_mb, lo, hi = [], FIRST_DELAY_S, PATCH_MB, None, None
        for i in range(ATTEMPTS):
            if time.time() - t0 > BUDGET_S:
                whys.append(f"budget of {BUDGET_S}s spent")
                break
            got = attempt(ctx, admin, settings, src, f"giga-evict-{ctx.run_id.lower()}"[:58] + f"-{i}", delay_s, patch_mb)
            if got["exercised"]:
                ctx.metric("exercised_attempt", i + 1)
                ctx.metric("delete_after_s", delay_s)
                ctx.metric("patch_mb", patch_mb)
                raise_bad(got["problems"], f"host {got['host']}: ")
                return
            whys.append(f"{delay_s:g}s: {got['why']}")
            ctx.note(f"attempt {i + 1}, DELETE after {delay_s:g}s: {got['why']}")
            delay_s, lo, hi = step(delay_s, got, lo, hi)
            patch_mb = next_patch_mb(patch_mb, got.get("window_s"))
        raise Fail(f"no attempt met a writer (no deferral, no race reported): {'; '.join(whys)[:900]}")
    except BaseException as e:
        err = e
        raise
    finally:
        with ctx.cleanup_phase():
            problems = settings.restore()
        if problems and (err is None or isinstance(err, Skip)):  # a skip must not hide a flag left on
            raise Fail("; ".join(problems))
        for p in problems:
            ctx.note(p)
