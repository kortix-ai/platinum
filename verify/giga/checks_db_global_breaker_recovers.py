"""A control plane cut off from its global database for 15 s recovers by itself (apps/api/src/db/breaker.ts).

Prod us-east 2026-12-29 21:12:49-23:58:39: after a ~10 s connect blip one control-plane process refused every
global-database call for 2 h 46 min ("circuit open for another 0ms") while the database answered its other processes,
until a person restarted it. Its breaker's trial call never reported (#5590), and a write that timed out could still
land after its caller was told to retry (#5601).

On the lane this drops the control plane's packets to its global database (meta.global_db_second_host: the same
database under a second address, which is what PT_DATABASE_URL_GLOBAL names there) for 15 s, then asserts:
  - while cut, global writes (an API key: api_keys is a global table) fail, the breaker opens, and with it open a
    global write is refused in under 2 s with the retryable 503;
  - after the link is back, a global write succeeds within 60 s and /health reads the circuit closed;
  - every write is where its answer said: a success exactly once, a retryable 503 never. (The mint's first global
    call is a read, so while the link is cut or the breaker open a mint ends there and its insert never starts;
    the second half guards against any write the cut let through after its caller was told to retry.)
The cut is an nft table on the CP box with a dead-man restore scheduled before it is added (chaos.py pattern).

Selected only on a target whose meta names global_db_second_host (Check.requires_meta): without it there is no
separate global database to cut, and the check is not run at all. A target that names it but gives no CP shell
(meta.cp_ssh, or a runner on the CP box) Fails.

Do NOT give the shared release lane a separate global database to run this. A control plane whose
PT_DATABASE_URL_GLOBAL is set is a region with its global tables elsewhere, and features that only exist in the home
region with one database turn themselves off there: apps/previews.ts previewsHere() is isHomeRegion() &&
!GLOBAL_DB_IS_SEPARATE, so apps.github_previews gets 409 region_unsupported. 2026-12-30: the lane ran with
PT_DATABASE_URL_GLOBAL for one evening, and two release gates (2f49d0675, 086a63b37) failed on apps.github_previews
until it was taken back. Run it on a target of its own, or against a copy of the control plane (cp_copy.with_copy)
started with the second address, so the lane keeps prod's home-region shape.
"""
import re
import threading
import time

from chaos import _cancel, _deadman, _local_cp, cp_run
from checks_deep_account import call, hide, iso_in, show
from core import Fail, check

TABLE = "inet giga_globaldb"
GONE = f"! nft list table {TABLE} >/dev/null 2>&1"
UNIT = "giga-globaldb-restore"
CUT_S = 15
RECOVER_S = 60
REFUSED_FAST_MS = 2_000


def _restore(run):
    """Remove the cut and prove it is gone, a few times over. Raises if it cannot: the dead-man is then left armed."""
    last = None
    for _ in range(3):
        try:
            run(f"nft delete table {TABLE} 2>/dev/null; {GONE}", check=True, timeout=60)
            return
        except Exception as e:  # noqa: BLE001 — an ssh hiccup, a sudo refusal: try again
            last = e
            time.sleep(2)
    raise Fail(f"could not remove nft table {TABLE} on the control plane ({last}); its dead-man timer {UNIT} stays armed "
               f"and removes it within {CUT_S + 120} s of the cut")


def _global_db(ctx):
    code, b, _ = call(ctx, "GET", "/health", key=False, record=False, retry=False, timeout=15)
    g = b.get("global_db") if isinstance(b, dict) else None
    return code, (g if isinstance(g, dict) else None)


def _mint(ctx, name, timeout=40):
    """POST /v1/auth/api-keys once, never retried: (status, body, ms). The token is hidden from every message."""
    body = {"name": name, "scopes": ["sandboxes:read"], "expires_at": iso_in(900)}
    code, b, ms = call(ctx, "POST", "/v1/auth/api-keys", body, timeout=timeout, record=False, retry=False)
    if isinstance(b, dict):
        hide(b.get("token"))
    return code, b, ms


def _keys(ctx, prefix):
    code, b, _ = call(ctx, "GET", "/v1/auth/api-keys", record=False)
    if code != 200 or not isinstance(b, list):
        raise Fail(f"GET /v1/auth/api-keys -> HTTP {code}: {show(b)}")
    return [k for k in b if str(k.get("name", "")).startswith(prefix) and not k.get("revokedAt")]


@check("db.global_breaker_recovers", "integrity", kind="correctness", cost="destructive", serial=True,
       requires_meta=("global_db_second_host",))
def global_breaker_recovers(ctx):
    """Global database cut for 15 s: writes fail, the breaker opens and refuses fast; after the link is back a write
    succeeds within 60 s, the circuit reads closed, and every write is where its answer said."""
    meta = ctx.t.meta
    host = str(meta.get("global_db_second_host") or "")
    port = int(meta.get("global_db_port") or 5432)
    if not re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", host):
        raise Fail(f"meta.global_db_second_host must be the IPv4 address PT_DATABASE_URL_GLOBAL names, got {host!r}")
    if not _local_cp(ctx) and not (meta.get("cp_ssh") or {}).get("host"):
        raise Fail("meta.global_db_second_host is set but there is no CP shell: set meta.cp_ssh {host, key}")

    def run(cmd, **kw):
        return cp_run(ctx, cmd, **kw)

    # A cut a previous run could not remove (it Failed saying so) is removed first: left, it holds the lane
    # off its global database and every later run would fail before reaching this point.
    _restore(run)
    _cancel(run, UNIT)
    code, g = _global_db(ctx)
    if code != 200 or not g or g.get("separate") is not True:
        raise Fail(f"GET /health global_db = {g} (HTTP {code}): the control plane has no separate global database; "
                   f"PT_DATABASE_URL_GLOBAL must name {host}:{port}")
    if g.get("circuit") != "closed":
        raise Fail(f"the global database circuit is already {g.get('circuit')} before the cut: {g}")

    prefix = f"giga-gdb-{ctx.run_id}"
    answered = []   # (name, status, error code)

    def mint(name, timeout=40):
        c, b, ms = _mint(ctx, name, timeout)
        answered.append((name, c, b.get("code") if isinstance(b, dict) else None))
        return c, b, ms

    try:
        _deadman(run, UNIT, CUT_S + 120, f"nft delete table {TABLE}")
        try:
            # Priority -150, before NAT's output hook (-100): the address matched is the one the control plane
            # dialled, even where the second address is a DNAT alias.
            run(f"nft delete table {TABLE} 2>/dev/null; nft add table {TABLE} && "
                f"nft add chain {TABLE} out '{{ type filter hook output priority -150 ; }}' && "
                f"nft add rule {TABLE} out ip daddr {host} tcp dport {port} drop", check=True)
            t_cut = time.time()
            # Three global writes at once: three connection failures open the breaker (TRIP_AFTER).
            threads = [threading.Thread(target=mint, args=(f"{prefix}-cut-{i}",), daemon=True) for i in range(3)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=45)
            cut = [a for a in answered if a[0].startswith(f"{prefix}-cut-")]
            if any(c in (200, 201) for _, c, _ in cut):
                raise Fail(f"a global write succeeded with the link cut: {cut} (is {host}:{port} the address the CP uses?)")
            code, g = _global_db(ctx)
            if not g or g.get("circuit") != "open":
                raise Fail(f"three failed global writes did not open the breaker: global_db {g}; answers {cut}")
            ctx.metric("global_db_open_s_while_cut", g.get("open_s"))
            c, b, ms = mint(f"{prefix}-open", timeout=20)
            ctx.metric("global_write_refused_ms", round(ms))
            if c != 503 or ms > REFUSED_FAST_MS:
                raise Fail(f"with the breaker open a global write answered HTTP {c} in {ms:.0f} ms "
                           f"(wanted a 503 within {REFUSED_FAST_MS} ms): {show(b)}")
            left = CUT_S - (time.time() - t_cut)
            if left > 0:
                time.sleep(left)
        finally:
            _restore(run)          # raises without cancelling the dead-man if the cut cannot be proven gone
            _cancel(run, UNIT)
        t_back = time.time()

        ok = None
        i = 0
        while time.time() - t_back < RECOVER_S:
            c, b, _ = mint(f"{prefix}-after-{i}", timeout=20)
            i += 1
            if c in (200, 201):
                ok = time.time() - t_back
                break
            time.sleep(2)
        if ok is None:
            raise Fail(f"no global write succeeded within {RECOVER_S} s after the link came back: "
                       f"{[a for a in answered if '-after-' in a[0]]}")
        ctx.metric("global_write_recovered_s", round(ok, 1))
        closed = None
        for _ in range(10):
            code, g = _global_db(ctx)
            if g and g.get("circuit") == "closed":
                closed = g
                break
            time.sleep(1)
        if not closed:
            raise Fail(f"a global write succeeded but /health still reads global_db {g}")

        names = [k.get("name") for k in _keys(ctx, prefix)]
        for name, c, err in answered:
            n = names.count(name)
            if c in (200, 201) and n != 1:
                raise Fail(f"{name} was answered {c} but exists {n} time(s)")
            if c == 503 and n != 0:
                raise Fail(f"{name} was answered a retryable 503 ({err}) but was written afterwards: a retry would duplicate it")
        ctx.metric("global_writes_answered", len(answered))
    finally:
        try:
            for k in _keys(ctx, prefix):
                call(ctx, "DELETE", f"/v1/auth/api-keys/{k['id']}", record=False)
        except Exception as e:  # noqa: BLE001
            ctx.note(f"cleanup of {prefix} keys failed: {e}")
