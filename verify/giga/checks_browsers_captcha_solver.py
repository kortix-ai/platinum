"""Browser CAPTCHA solving: the control plane sees a solve the moment its solver has it.

The control plane asks the solver about a new task at once, and paces its asks from the start of one to the start of the
next (half a second while the task is young), never from an answer. The solver it uses in production holds an ask until
the task is ready; the release lane's stub (127.0.0.1:18090) answers at once and has a token 1.5 s after the task is
made. A browser with captcha "auto" (click off) opens a sign-in form with Cloudflare's always-interactive Turnstile test
widget, served from inside its own guest on localhost; the client only navigates. The agent asks for a solve, and
GET /v1/browsers/:id/captcha must show it solved with the control plane's latency under 1.8 s against the stub (before:
the first ask 1 s after the task, the next 1 s after its answer: 2.0 s). The stub's token in the page says the target's
solver is the stub; against any other solver the latency is that solver's own and the check skips after the solve.
At most one solve (max_solves 1): $0 on the lane, one solve's price on a target with a real solver.
"""
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import PORT, _create_with_click, _granted, _report, _serve
from core import Fail, Skip, check, clock

STUB_TOKEN = "STUB.LANE.TOKEN."
LIMIT_MS = 1800


@check("browsers.captcha_solve_seen_at_once", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_solve_seen_at_once(ctx):
    """A solve the lane's stub has 1.5 s after its task is made is seen by the control plane within 1.8 s, not at its next 1 s poll; the token is in the page."""
    with browsers_on(ctx), failure_metric(ctx):
        with _granted(ctx, {"captchaSolving": True, "captchaClick": False}):
            bid, sid, cdp = _create_with_click(ctx, False, {"solve": "auto", "max_solves": 1})
            try:
                _serve(ctx, sid)
                c = _Cdp(cdp)
                try:
                    t = c.call("Target.createTarget", {"url": "about:blank"}) or {}
                    a = c.call("Target.attachToTarget", {"targetId": t.get("targetId"), "flatten": True}) or {}
                    s = a.get("sessionId")
                    if not s:
                        raise Fail(f"no session on a new tab: {t} {a}")
                    c.call("Page.navigate", {"url": f"http://localhost:{PORT}/widget"}, session=s, timeout=30)
                    rep, done, end = {}, [], clock() + 40
                    while not done and clock() < end:
                        time.sleep(1)
                        rep = _report(ctx, bid)
                        done = [x for x in rep.get("solves", []) if x.get("type") == "turnstile" and x.get("status") in ("solved", "failed")]
                    r = c.call("Runtime.evaluate", {"expression": "(document.querySelector('input[name=\"cf-turnstile-response\"]') || {}).value || ''",
                                                    "returnByValue": True}, session=s) or {}
                    token = str(((r.get("result") or {}).get("value")) or "")
                finally:
                    c.close()
                if not done:
                    raise Fail(f"no Turnstile solve ended within 40 s: {str(rep)[:300]}")
                solve = done[0]
                if solve.get("status") != "solved":
                    if not token.startswith(STUB_TOKEN):
                        raise Skip(f"this target's solver is not the lane's stub and did not solve the test widget ({solve.get('code')})")
                    raise Fail(f"the stub's solve failed: {str(solve)[:200]}")
                if not token.startswith(STUB_TOKEN):
                    raise Skip(f"this target's solver is not the lane's stub: its {solve.get('latency_ms')} ms are its own")
                ms = solve.get("latency_ms")
                if not isinstance(ms, (int, float)):
                    raise Fail(f"the solve has no latency: {str(solve)[:200]}")
                ctx.time("browsers_captcha_stub_solve", ms)
                if ms >= LIMIT_MS:
                    raise Fail(f"the control plane saw the stub's solve {ms} ms after the task, not within {LIMIT_MS} ms of it (ready at 1500)")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
