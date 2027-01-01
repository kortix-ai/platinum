"""The global database's circuit breaker, as GET /health reports it (apps/api/src/db/breaker.ts, db/global.ts
globalDbHealth). Prod us-east 2026-12-29 21:12:49-23:58:39: after a ~10 s connect blip one control-plane process
refused every global-database call for 2 h 46 min ("circuit open for another 0ms") while the database answered its
other processes and /health read ok, because the breaker's trial call, a drizzle select read through `.values()`,
never reported. /health now names what this process sees: `global_db` is {separate: false} where the control plane's
own database is the global one, else {separate: true, circuit, open_s}. On a healthy target the breaker has not been
open for two minutes, the threshold alert-cron pages at. Unauthenticated, read-only: runs on every target, single- or multi-region."""
import json

from core import Fail, check
from checks_meta import _http, _no_secret, _text

CIRCUITS = ("closed", "open")
OPEN_FAIL_S = 120


@check("db.global_breaker_health", "meta", kind="correctness", cost="light")
def global_breaker_health(ctx):
    """GET /health (no key) answers 200 status=ok with a well-formed `global_db`; where the global database is
    separate, its breaker has not been open for two minutes (no global call answered since it tripped)."""
    code, _, body = _http(ctx, "GET", "/health", key=False, timeout=30)
    try:
        b = json.loads(body)
    except (TypeError, ValueError):
        b = None
    if code != 200 or not isinstance(b, dict) or b.get("status") != "ok":
        raise Fail(f"GET /health -> HTTP {code}: {_text(body, 200)} (wanted 200 status=ok)")
    _no_secret(body, "GET /health")
    g = b.get("global_db")
    if not isinstance(g, dict) or not isinstance(g.get("separate"), bool):
        raise Fail(f"GET /health has no global_db {{separate: bool, ...}}: {_text(body, 240)}")
    ctx.metric("global_db_separate", 1 if g["separate"] else 0)
    if not g["separate"]:
        if set(g) != {"separate"}:
            raise Fail(f"GET /health global_db without a separate global database carries more than separate: {g}")
        return
    circuit, unreachable = g.get("circuit"), g.get("open_s")
    if circuit not in CIRCUITS or not isinstance(unreachable, int) or isinstance(unreachable, bool) or unreachable < 0:
        raise Fail(f"GET /health global_db is malformed: {g} (circuit one of {CIRCUITS}, open_s a whole number >= 0)")
    ctx.metric("global_db_open_s", unreachable)
    # The threshold alert-cron pages at (apps/api/src/globalDbAlert.ts GLOBAL_DB_OPEN_ALERT_S): a short trip that
    # recovers is the breaker doing its job; two minutes with no global call answered is a process that cannot.
    if circuit == "open" and unreachable >= OPEN_FAIL_S:
        raise Fail(f"this control-plane process cannot use the global database: circuit open for {unreachable} s "
                   f"(template writes, API-key and credential writes, audit and billing shipping are refused meanwhile)")
