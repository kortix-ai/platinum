"""Browser CAPTCHA solving: the control plane sees a solve the moment its solver has it.

The control plane asks the solver about a new task at once, and paces its asks from the start of one to the start of the
next (half a second while the task is young), never from an answer. The solver it uses in production holds an ask until
the task is ready; the release lane's stub (127.0.0.1:18090) answers at once and has a token 1.5 s after the task is
made. A browser with captcha "auto" (click off) opens a sign-in form with Cloudflare's always-interactive Turnstile test
widget, served from inside its own guest on localhost; the client only navigates. The agent asks for a solve, and
GET /v1/browsers/:id/captcha must show it solved with the control plane's latency under 1.8 s against the stub (before:
the first ask 1 s after the task, the next 1 s after its answer: 2.0 s), and the stub's token in the page. Only the
lanes (`--target lane` or `lane-ns`, core.NO_PREVIEW_ROUTE's names) run the stub. On any other target the solver is a
real one, whose time is its own and which refuses Cloudflare's test sitekeys: there the check drives the same hop and
asserts its end, the refusal reaching the agent as a coded failure, free. $0 either way (max_solves 1 bounds a real
solver that would solve it to one).
"""
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_captcha_click import PORT, _create_with_click, _granted, _report, _serve
from core import NO_PREVIEW_ROUTE, Fail, check, clock

STUB_TOKEN = "STUB.LANE.TOKEN."
LIMIT_MS = 1800
TOKEN_JS = "(document.querySelector('input[name=\"cf-turnstile-response\"]') || {}).value || ''"


@check("browsers.captcha_solve_seen_at_once", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_captcha_solve_seen_at_once(ctx):
    """A solve the lane's stub has 1.5 s after its task is made is seen by the control plane within 1.8 s, not at its next 1 s poll; the token is in the page."""
    lane = ctx.t.name in NO_PREVIEW_ROUTE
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
                    if not done:
                        raise Fail(f"no Turnstile solve ended within 40 s: {str(rep)[:300]}")
                    solve = done[0]
                    if not lane:
                        # A real solver: the hop ends at its answer, a coded failure for the test sitekey, free.
                        if solve.get("status") == "failed" and solve.get("code") and solve.get("price_usd") == 0:
                            ctx.metric("browsers_captcha_solve_hop_real_solver", f"refused free ({solve.get('code')}); the timing is the lane's")
                            return
                        if solve.get("status") == "solved":
                            ctx.metric("browsers_captcha_solve_hop_real_solver", f"solved in {solve.get('latency_ms')} ms; the timing is the lane's")
                            return
                        raise Fail(f"the real solver's answer did not end the solve as a coded failure or a solve: {str(solve)[:200]}")
                    if solve.get("status") != "solved":
                        raise Fail(f"the stub's solve failed: {str(solve)[:200]}")
                    # The agent puts the token in the page a moment after the control plane settled the solve.
                    token, end = "", clock() + 5
                    while not token.startswith(STUB_TOKEN) and clock() < end:
                        r = c.call("Runtime.evaluate", {"expression": TOKEN_JS, "returnByValue": True}, session=s)
                        if r is None:
                            raise Fail("the page did not answer a read of its Turnstile field")
                        token = str(((r.get("result") or {}).get("value")) or "")
                        if not token.startswith(STUB_TOKEN):
                            time.sleep(0.25)
                finally:
                    c.close()
                if not token.startswith(STUB_TOKEN):
                    raise Fail(f"the stub's token never reached the page's Turnstile field within 5 s of the solve (read {token[:24]!r})")
                ms = solve.get("latency_ms")
                if not isinstance(ms, (int, float)):
                    raise Fail(f"the solve has no latency: {str(solve)[:200]}")
                ctx.time("browsers_captcha_stub_solve", ms)
                if ms >= LIMIT_MS:
                    raise Fail(f"the control plane saw the stub's solve {ms} ms after the task, not within {LIMIT_MS} ms of it (ready at 1500)")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
