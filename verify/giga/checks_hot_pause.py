"""Hot pause (flags.hot_pause plus limits.org_overrides[org].hotPause; apps/api/src/hotPause.ts,
hosts/host-agent/cmd/host-agent/hot_pause.go).

The check turns flags.hot_pause on and grants its own org a short window, with the target's operator
credential, and puts both back after (the flag deleted when it was never stored, the org's override set back
or unset). Then a /pause keeps the VM paused in place for that window instead of writing a memory image and
stopping it:

- pause, then resume at once: the pause answers `stopped`, memory_saved null (nothing is saved yet),
  memory_in_place true and hot_pause_until; GET reads `stopped` with hotPausedUntil (a paused sandbox is a
  stopped one) and exec answers 409; the resume answers running, restore "memory", hot_resume true, and a
  process started before the pause is the same process after it, its counter still counting;
- pause, then wait past the window: the host runs the stop the pause would have been and reports it
  (hotPausedUntil clears on GET, memory_saved true: that stop saved the memory); the resume is an ordinary
  memory restore (no hot_resume) and the box runs with its files;
- pause, then delete at once: the delete of a hot-paused box ends it (GET 404) with nothing left running.

The org's window as it was before is read before the PATCH (never from the PATCH's own answer), so a PATCH that
lands and then errors still puts back exactly what was there.

A pause the host did not keep in place (the grant had not reached the control plane that served it yet, or the
host was at its memory line) is resumed and tried again, PAUSE_TRIES times at most; then the check fails and
names what the host logged for it, when it can read the hosts. Never a Skip on a target that runs it: only an
API without the flag (it predates the hot pause) or a target without an operator credential skips.

Timed: hot_pause_api, hot_resume_api, spilled_resume_api, hot_spill_reported. Serial: the grant is the org's,
so no other check's pause may run while it is set.

lifecycle.hot_pause_stop: the same grant plus the org's hotPauseStop opt-in makes a plain /stop (an SDK's stop(),
which keeps memory) pause in place as /pause does, and answers as /pause does (memory_saved null, never false: an
SDK that pauses with stop() reads false as "only the disk was saved"). Timed: hot_stop_api, hot_stop_resume_api.

lifecycle.hot_resume_fast: the grant plus resumeViaStart and hotResumeFast: a resume of a hot-paused box goes out
/start's fast way (flags.hot_resume_fast) and is still the same resume: hot_resume, the same process, its files,
GET running with no hotPausedUntil. Timed: hot_fast_pause_api, hot_fast_resume_api.
"""
import shlex
import time

import gutil as g
from core import Fail, Skip, check, request_pause
from checks_browsers import _operator_key
from checks_browsers_warm_pool import _override

FLAG = "flags.hot_pause"
OVERRIDES = "limits.org_overrides"
FIELD = "hotPause"
STOP_FIELD = "hotPauseStop"
FAST_FIELD = "hotResumeFast"
VIA_START = "resumeViaStart"
WINDOW_S = 4
# app_config reaches every control-plane process within its ~20 s refresh; the writing process at once.
CONFIG_SETTLE_S = 25
PAUSE_TRIES = 3
RETRY_GAP_S = 10
# setsid: an exec's process group ends with the exec (Dev 2026-12-25: a plain `nohup ... &` counter ran ~0.3 s and was
# gone before any pause, so every run failed "process ... is gone after its resume" with the hot pause working).
COUNTER = ("setsid nohup sh -c 'i=0; while :; do i=$((i+1)); echo $i > /root/hp.cnt; sleep 0.05; done' "
           ">/dev/null 2>&1 < /dev/null & echo $!")


def _sleep(ctx, seconds):
    request_pause(ctx, seconds)


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _settings(ctx, admin, org):
    """What the check will change, as it is now: ((True, value) when FLAG is stored, (False, None) at its default,
    and the org's own window or None). Skip when this API has no such flag."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    rows = (b or {}).get("config") if code == 200 and isinstance(b, dict) else None
    if not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    row = next((r for r in rows if isinstance(r, dict) and r.get("key") == FLAG), None)
    if row is None:
        raise Skip(f"{FLAG} is not a setting of this API: it predates the hot pause")
    flag = (True, row.get("value")) if row.get("source") == "db" else (False, None)
    ov = next((r for r in rows if isinstance(r, dict) and r.get("key") == OVERRIDES), None)
    if ov is None or not isinstance(ov.get("value"), dict):
        raise Fail(f"GET /internal/admin/config.json has no readable {OVERRIDES}: the org's window could not be put back")
    entry = ov["value"].get(org)
    window = entry.get(FIELD) if isinstance(entry, dict) else None
    return flag, window if isinstance(window, int) and window > 0 else None


def _put_flag(ctx, admin, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")


def _delete_flag(ctx, admin):
    code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", retry_503=False, headers=_as(admin))
    if code not in (200, 204, 404):
        raise Fail(f"DELETE /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")


def _get(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
    return b


def _pause(ctx, sid):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/pause?wait_for_state=stopped&wait_timeout_ms=30000", {}, timeout=60)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "stopped":
        raise Fail(f"pause -> {code}: {str(b)[:200]}, wanted 200 stopped")
    return b, ms


def _resume(ctx, sid):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/resume?wait_for_state=running&wait_timeout_ms=30000", {}, timeout=60)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "running":
        raise Fail(f"resume -> {code}: {str(b)[:200]}, wanted 200 running")
    return b, ms


def _counter(ctx, sid):
    return int(ctx.exec(sid, "cat /root/hp.cnt")[0].strip() or 0)


def is_hot(b):
    """Whether a pause's answer is a hot pause: nothing saved yet, the memory in place, a window end."""
    return isinstance(b, dict) and b.get("memory_in_place") is True and bool(b.get("hot_pause_until")) \
        and b.get("memory_saved") is None


def host_lines(ctx, sid, since):
    """What the hosts logged about this sandbox's hot pauses since `since` (epoch s); "" without host access."""
    out = []
    for host, key in g.target_hosts(ctx):
        try:
            r = g._ssh(host, key, f"sudo -n journalctl -u platinum-host-agent --since @{int(since)} --no-pager -o cat | "
                                  f"grep -F {shlex.quote('[hot-pause] ' + sid)} | tail -n 5 || true", 60)
            out.append(r.stdout.strip())
        except Exception as e:  # noqa: BLE001 - only for the failure message
            out.append(f"({host}: {e})")
    return " | ".join(x for x in out if x)


def hot_pause(ctx, sid, since):
    """Pauses sid until a pause is hot: (answer, ms, pid of the counter it froze). A pause the host did not keep
    in place is resumed and tried again after RETRY_GAP_S, PAUSE_TRIES times in all; then Fail."""
    misses = []
    for i in range(PAUSE_TRIES):
        pid = ctx.exec(sid, COUNTER)[0].strip()
        _sleep(ctx, 0.3)
        if ctx.exec(sid, f"kill -0 {pid} && echo alive")[0].strip() != "alive":
            raise Fail(f"the counter process {pid} died before any pause: the check's own probe, not the hot pause")
        b, ms = _pause(ctx, sid)
        if is_hot(b):
            if misses:
                ctx.note(f"hot pause on try {i + 1}: earlier pauses stopped as before ({'; '.join(misses)})")
            return b, ms, pid
        if b.get("memory_in_place") is not None or b.get("hot_pause_until") is not None:
            raise Fail(f"a granted pause answered {b}: half a hot pause (memory_in_place and hot_pause_until come "
                       "together, with memory_saved null)")
        misses.append(f"try {i + 1}: memory_saved={b.get('memory_saved')!r}")
        _resume(ctx, sid)
        if i + 1 < PAUSE_TRIES:
            _sleep(ctx, RETRY_GAP_S)
    raise Fail(f"no pause of {PAUSE_TRIES} was kept in place with the grant set ({'; '.join(misses)}); "
               f"the hosts logged: {host_lines(ctx, sid, since) or 'nothing readable'}")


@check("lifecycle.hot_pause_resume", "lifecycle", kind="correctness", cost="heavy", serial=True)
def hot_pause_resume(ctx):
    """With flags.hot_pause on and the org granted: pause+resume at once runs the same VM again (hot_resume, same
    process); pause, wait past the window, resume is an ordinary resume after the host's own stop. Puts the flag
    and the org's override back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the hot pause is turned on and granted by an operator")
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    (flag_was_set, flag_old), was = _settings(ctx, admin, org)
    flag_put = override_set = done = False
    since = time.time() - 5
    try:
        flag_put = True  # before the PUT: one that lands and then errors is still put back
        _put_flag(ctx, admin, True)
        override_set = True
        r = _override(ctx, admin, org, {"set": {FIELD: WINDOW_S}})
        if (r.get("entry") or {}).get(FIELD) != WINDOW_S:
            raise Fail(f"PATCH org-overrides set {FIELD}={WINDOW_S}, the entry reads {r.get('entry')}")
        t_set = time.monotonic()
        sid, _ = ctx.create()
        ctx.exec(sid, "echo kept > /root/hp.txt && sync")
        _sleep(ctx, max(0.0, CONFIG_SETTLE_S - (time.monotonic() - t_set)))

        # 1. pause, resume at once: in place.
        b, ms, pid = hot_pause(ctx, sid, since)
        ctx.time("hot_pause_api", ms)
        g1 = _get(ctx, sid)
        if g1.get("state") != "stopped" or not g1.get("hotPausedUntil"):
            raise Fail(f"GET after a hot pause reads state={g1.get('state')!r} hotPausedUntil={g1.get('hotPausedUntil')!r}")
        code, eb, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true"}, retry_503=False)
        if code != 409:
            raise Fail(f"exec of a hot-paused (stopped) box -> {code}: {str(eb)[:160]}, wanted 409")
        rb, ms = _resume(ctx, sid)
        ctx.time("hot_resume_api", ms)
        if rb.get("hot_resume") is not True or rb.get("restore") != "memory" or rb.get("ram_restored") is not True:
            raise Fail(f"a resume inside the window answered {rb}, wanted restore memory and hot_resume true")
        if ctx.exec(sid, f"kill -0 {pid} && echo alive")[0].strip() != "alive":
            raise Fail(f"process {pid} started before the hot pause is gone after its resume")
        before = _counter(ctx, sid)
        _sleep(ctx, 0.5)
        if _counter(ctx, sid) <= before:
            raise Fail("the counter process stopped counting after the hot resume")
        if _get(ctx, sid).get("hotPausedUntil"):
            raise Fail("hotPausedUntil still set on a running box")

        # 2. pause, wait past the window: the host's own stop, then an ordinary resume.
        b, ms, _ = hot_pause(ctx, sid, since)
        ctx.time("hot_pause_api", ms)
        t0 = time.monotonic()
        end = t0 + WINDOW_S + 60
        while time.monotonic() < end:
            g2 = _get(ctx, sid)
            if g2.get("state") != "stopped":
                raise Fail(f"a hot-paused box left stopped on its own: {g2.get('state')!r}")
            if not g2.get("hotPausedUntil"):
                break
            _sleep(ctx, 0.5)
        else:
            raise Fail(f"the host did not report the end of a {WINDOW_S} s hot pause within {WINDOW_S + 60} s")
        ctx.time("hot_spill_reported", (time.monotonic() - t0) * 1000)
        saved = g2.get("memory_saved")
        if saved is not True:
            raise Fail(f"after the host's own stop GET reads memory_saved={saved!r}: the stop that ends a hot pause "
                       "must save the memory, as the pause it stands in for would have")
        rb, ms = _resume(ctx, sid)
        ctx.time("spilled_resume_api", ms)
        if rb.get("hot_resume"):
            raise Fail(f"a resume after the window answered hot_resume: {rb}")
        if rb.get("restore") != "memory":
            raise Fail(f"the stop that ended the window saved the memory, the resume restored {rb.get('restore')!r}")
        if ctx.exec(sid, "cat /root/hp.txt")[0].strip() != "kept":
            raise Fail("a file written before the pauses is gone after the spilled resume")
        ctx.metric("spilled_restore", rb.get("restore"))

        # 3. pause, delete at once: the delete ends the hot pause, and the box is gone.
        hot_pause(ctx, sid, since)
        code, db_, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
        if code not in (200, 202, 204):
            raise Fail(f"DELETE of a hot-paused box -> {code}: {str(db_)[:160]}")
        end = time.monotonic() + 60
        while time.monotonic() < end:
            code, gb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
            if code == 404 or (isinstance(gb, dict) and gb.get("state") == "deleted"):
                break
            if isinstance(gb, dict) and gb.get("state") == "running":
                raise Fail("a hot-paused box ran again on its way to being deleted")
            _sleep(ctx, 0.5)
        else:
            raise Fail("a hot-paused box was not deleted within 60 s")
        done = True
    finally:
        problems = []
        if override_set:
            patch = {"set": {FIELD: was}} if isinstance(was, int) and was > 0 else {"unset": [FIELD]}
            try:
                _override(ctx, admin, org, patch)
            except Fail as e:
                problems.append(f"the org override {FIELD} was not put back: {e}")
        if flag_put:
            try:
                if flag_was_set:
                    _put_flag(ctx, admin, flag_old)
                else:
                    _delete_flag(ctx, admin)
            except Fail as e:
                problems.append(f"{FLAG} was not put back: {e}")
        for p in problems:
            ctx.note(p)
        # What the check changed and could not put back fails it (other checks' pauses would be hot); a failure
        # already on its way out is not replaced.
        if problems and done:
            raise Fail("; ".join(problems))


def _org_entry(ctx, admin, org):
    """The org's own limits.org_overrides entry as it is now ({} when it has none)."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    rows = (b or {}).get("config") if code == 200 and isinstance(b, dict) else None
    ov = next((r for r in rows or [] if isinstance(r, dict) and r.get("key") == OVERRIDES), None)
    if ov is None or not isinstance(ov.get("value"), dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: no readable {OVERRIDES}, the org's entry could not be put back")
    entry = ov["value"].get(org)
    return entry if isinstance(entry, dict) else {}


def _stop(ctx, sid):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped&wait_timeout_ms=30000", {}, timeout=60)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "stopped":
        raise Fail(f"stop -> {code}: {str(b)[:200]}, wanted 200 stopped")
    return b, ms


@check("lifecycle.hot_pause_stop", "lifecycle", kind="correctness", cost="heavy", serial=True)
def hot_pause_stop(ctx):
    """With flags.hot_pause on, the org granted and its hotPauseStop opt-in: a plain /stop (no body, as an SDK's
    stop() sends) pauses in place and answers memory_saved null (never false), memory_in_place and
    hot_pause_until; the resume runs the same process again (hot_resume). Puts the flag and both fields back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the hot pause is turned on and granted by an operator")
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    (flag_was_set, flag_old), _ = _settings(ctx, admin, org)
    entry = _org_entry(ctx, admin, org)
    flag_put = override_set = done = False
    since = time.time() - 5
    try:
        # The grant first: an API that predates the opt-in refuses the field, and the check skips with nothing
        # changed. A grant without the flag does nothing.
        override_set = True  # before the PATCH: one that lands and then errors is still put back
        try:
            r = _override(ctx, admin, org, {"set": {FIELD: WINDOW_S, STOP_FIELD: True}})
        except Fail as e:
            if f'"{STOP_FIELD}" is not patchable' in str(e):
                override_set = False  # refused whole: nothing was written
                raise Skip(f"{STOP_FIELD} is not an org override of this API: it predates the /stop opt-in") from e
            raise
        got = r.get("entry") or {}
        if got.get(FIELD) != WINDOW_S or got.get(STOP_FIELD) is not True:
            raise Fail(f"PATCH org-overrides set {FIELD}={WINDOW_S} {STOP_FIELD}=true, the entry reads {got}")
        flag_put = True  # before the PUT: one that lands and then errors is still put back
        _put_flag(ctx, admin, True)
        t_set = time.monotonic()
        sid, _ = ctx.create()
        ctx.exec(sid, "echo kept > /root/hp.txt && sync")
        _sleep(ctx, max(0.0, CONFIG_SETTLE_S - (time.monotonic() - t_set)))

        misses = []
        for i in range(PAUSE_TRIES):
            pid = ctx.exec(sid, COUNTER)[0].strip()
            _sleep(ctx, 0.3)
            if ctx.exec(sid, f"kill -0 {pid} && echo alive")[0].strip() != "alive":
                raise Fail(f"the counter process {pid} died before any stop: the check's own probe, not the hot pause")
            b, ms = _stop(ctx, sid)
            if b.get("memory_saved") is False:
                raise Fail(f"a /stop with the opt-in answered memory_saved false: {b}")
            if is_hot(b):
                break
            if b.get("memory_in_place") is not None or b.get("hot_pause_until") is not None:
                raise Fail(f"an opted-in /stop answered {b}: half a hot pause")
            misses.append(f"try {i + 1}: memory_saved={b.get('memory_saved')!r}")
            _resume(ctx, sid)
            if i + 1 < PAUSE_TRIES:
                _sleep(ctx, RETRY_GAP_S)
        else:
            raise Fail(f"no /stop of {PAUSE_TRIES} was kept in place with the grant and the opt-in set "
                       f"({'; '.join(misses)}); the hosts logged: {host_lines(ctx, sid, since) or 'nothing readable'}")
        ctx.time("hot_stop_api", ms)
        g1 = _get(ctx, sid)
        if g1.get("state") != "stopped" or not g1.get("hotPausedUntil"):
            raise Fail(f"GET after a hot /stop reads state={g1.get('state')!r} hotPausedUntil={g1.get('hotPausedUntil')!r}")
        rb, ms = _resume(ctx, sid)
        ctx.time("hot_stop_resume_api", ms)
        if rb.get("hot_resume") is not True or rb.get("restore") != "memory":
            raise Fail(f"a resume inside the window of a hot /stop answered {rb}, wanted restore memory and hot_resume true")
        if ctx.exec(sid, f"kill -0 {pid} && echo alive")[0].strip() != "alive":
            raise Fail(f"process {pid} started before the hot /stop is gone after its resume")
        if ctx.exec(sid, "cat /root/hp.txt")[0].strip() != "kept":
            raise Fail("a file written before the hot /stop is gone after its resume")
        done = True
    finally:
        problems = []
        if override_set:
            # One PATCH, set and unset together (applied as one write): both fields back as they were, or neither.
            put = {k: entry[k] for k in (FIELD, STOP_FIELD) if k in entry}
            gone = [k for k in (FIELD, STOP_FIELD) if k not in entry]
            try:
                _override(ctx, admin, org, {**({"set": put} if put else {}), **({"unset": gone} if gone else {})})
            except Fail as e:
                problems.append(f"the org overrides {FIELD}/{STOP_FIELD} were not put back: {e}")
        if flag_put:
            try:
                if flag_was_set:
                    _put_flag(ctx, admin, flag_old)
                else:
                    _delete_flag(ctx, admin)
            except Fail as e:
                problems.append(f"{FLAG} was not put back: {e}")
        for p in problems:
            ctx.note(p)
        if problems and done:
            raise Fail("; ".join(problems))


@check("lifecycle.hot_resume_fast", "lifecycle", kind="correctness", cost="heavy", serial=True)
def hot_resume_fast(ctx):
    """With flags.hot_pause on, the org granted and its resumeViaStart and hotResumeFast settings: a resume of a
    hot-paused box answers running, restore memory, hot_resume true, and the process started before the pause is
    the same process, still counting. Puts the flag and the three fields back with one PATCH."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the hot pause is turned on and granted by an operator")
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    (flag_was_set, flag_old), _ = _settings(ctx, admin, org)
    entry = _org_entry(ctx, admin, org)
    fields = (FIELD, VIA_START, FAST_FIELD)
    flag_put = override_set = done = False
    since = time.time() - 5
    try:
        override_set = True  # before the PATCH: one that lands and then errors is still put back
        try:
            r = _override(ctx, admin, org, {"set": {FIELD: WINDOW_S, VIA_START: True, FAST_FIELD: True}})
        except Fail as e:
            if f'"{FAST_FIELD}" is not patchable' in str(e):
                override_set = False  # refused whole: nothing was written
                raise Skip(f"{FAST_FIELD} is not an org override of this API: it predates the fast hot resume") from e
            raise
        got = r.get("entry") or {}
        if got.get(FIELD) != WINDOW_S or got.get(VIA_START) is not True or got.get(FAST_FIELD) is not True:
            raise Fail(f"PATCH org-overrides set {FIELD}={WINDOW_S} {VIA_START} {FAST_FIELD}, the entry reads {got}")
        flag_put = True  # before the PUT: one that lands and then errors is still put back
        _put_flag(ctx, admin, True)
        t_set = time.monotonic()
        sid, _ = ctx.create()
        ctx.exec(sid, "echo kept > /root/hp.txt && sync")
        _sleep(ctx, max(0.0, CONFIG_SETTLE_S - (time.monotonic() - t_set)))

        b, ms, pid = hot_pause(ctx, sid, since)
        ctx.time("hot_fast_pause_api", ms)
        rb, ms = _resume(ctx, sid)
        ctx.time("hot_fast_resume_api", ms)
        if rb.get("hot_resume") is not True or rb.get("restore") != "memory" or rb.get("ram_restored") is not True:
            raise Fail(f"a fast resume inside the window answered {rb}, wanted restore memory and hot_resume true")
        if ctx.exec(sid, f"kill -0 {pid} && echo alive")[0].strip() != "alive":
            raise Fail(f"process {pid} started before the hot pause is gone after its fast resume")
        before = _counter(ctx, sid)
        _sleep(ctx, 0.5)
        if _counter(ctx, sid) <= before:
            raise Fail("the counter process stopped counting after the fast resume")
        if ctx.exec(sid, "cat /root/hp.txt")[0].strip() != "kept":
            raise Fail("a file written before the hot pause is gone after its fast resume")
        g1 = _get(ctx, sid)
        if g1.get("state") != "running" or g1.get("hotPausedUntil"):
            raise Fail(f"GET after a fast resume reads state={g1.get('state')!r} hotPausedUntil={g1.get('hotPausedUntil')!r}")
        done = True
    finally:
        problems = []
        if override_set:
            put = {k: entry[k] for k in fields if k in entry}
            gone = [k for k in fields if k not in entry]
            try:
                _override(ctx, admin, org, {**({"set": put} if put else {}), **({"unset": gone} if gone else {})})
            except Fail as e:
                problems.append(f"the org overrides {'/'.join(fields)} were not put back: {e}")
        if flag_put:
            try:
                if flag_was_set:
                    _put_flag(ctx, admin, flag_old)
                else:
                    _delete_flag(ctx, admin)
            except Fail as e:
                problems.append(f"{FLAG} was not put back: {e}")
        for p in problems:
            ctx.note(p)
        if problems and done:
            raise Fail("; ".join(problems))
