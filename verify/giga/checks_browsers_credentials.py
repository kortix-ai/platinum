"""Browser credentials (saved logins): write-only, restricted-only, and typed where no CDP client sees.

Saved logins ship off: an org without limits.org_overrides[org].credentials gets 404
credentials_not_enabled, and both checks skip there (an operator key is always granted).

The light check makes no browser. It saves a login with made-up values, asserts that neither the
create's answer nor a read by name carries the username, the password or the TOTP secret, that an
http origin and a wildcard are refused by the API, and that a browser create with the login and
`cdp_access: "full"` is refused with credentials_need_restricted_cdp before anything is made.

The heavy check creates a browser with the login (restricted CDP by default), connects to its CDP
URL as an agent would, with target discovery and a browser-wide auto-attach on, and asks the
browser to sign in at https://example.com, a public page with no login form. The answer must be
no_login_form with nothing typed: the whole guest path ran (the payload file, the login component,
its private browser context named for the filter, the navigation and the form search). The agent's
connection must never hear of a target outside the default browser context, nor see any value of
the login, and its browser-wide Fetch.enable is refused.
"""
import contextlib
import json
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_restricted import _namespace_on
from core import Fail, Skip, check

SITE = "https://example.com"


def _fake():
    """Made-up values for one run: no real account's."""
    tag = os.urandom(6).hex()
    b32 = "".join("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[b & 31] for b in os.urandom(20))
    return {"name": f"giga-login-{tag}", "username": f"giga-{tag}@example.com", "password": f"giga-pw-{os.urandom(9).hex()}", "totp_secret": b32}


def _values(f):
    return [f["username"], f["password"], f["totp_secret"]]


@contextlib.contextmanager
def _login(ctx, f, origins=(SITE,)):
    code, made, _ = ctx.req("POST", "/v1/browsers/credentials", {
        "name": f["name"], "origins": list(origins), "username": f["username"], "password": f["password"], "totp_secret": f["totp_secret"],
    }, retry_503=False)
    if code == 404 and isinstance(made, dict) and made.get("code") == "credentials_not_enabled":
        raise Skip("saved logins are not enabled for this target's organization (limits.org_overrides[org].credentials)")
    if code != 201 or not isinstance(made, dict):
        raise Fail(f"credential create -> {code}: {str(made)[:160]}")
    try:
        yield made
    finally:
        ctx.req("DELETE", f"/v1/browsers/credentials/{made['id']}", retry_503=False)


@check("browsers.credentials_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_credentials_contract(ctx):
    with _namespace_on(ctx), failure_metric(ctx):
        f = _fake()
        with _login(ctx, f) as made:
            code, read, _ = ctx.req("GET", f"/v1/browsers/credentials/{f['name']}", retry_503=False)
            shown = json.dumps([made, read])
            leaked = [v for v in _values(f) if v in shown]
            ctx.metric("values_in_reads", len(leaked))
            if code != 200 or leaked or read.get("has_totp") is not True or read.get("origins") != [SITE]:
                raise Fail(f"read -> {code}: has_totp={read.get('has_totp') if isinstance(read, dict) else None}, values shown: {len(leaked)}")
            for origins in (["http://example.com"], ["https://*.example.com"]):
                code, b, _ = ctx.req("POST", "/v1/browsers/credentials", {**{k: f[k] for k in ("username", "password")}, "name": f"{f['name']}-x", "origins": origins}, retry_503=False)
                if code != 400 or any(v in json.dumps(b) for v in _values(f)):
                    raise Fail(f"origins {origins} -> {code}: {str(b)[:160]} (want a 400 that carries no value)")
            code, b, _ = ctx.req("POST", "/v1/browsers", {"credentials": [f["name"]], "cdp_access": "full"}, retry_503=False)
            if code != 400 or not isinstance(b, dict) or b.get("code") != "credentials_need_restricted_cdp":
                raise Fail(f"a full-CDP browser with a login -> {code}: {str(b)[:160]} (want 400 credentials_need_restricted_cdp)")
            ctx.metric("contract", "write-only, https origins only, restricted CDP only")


@check("browsers.credentials_login", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_credentials_login(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        f = _fake()
        with _login(ctx, f):
            ctx.reserve()
            end = time.monotonic() + 600
            while True:
                code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f["name"], "credentials": [f["name"]]}, timeout=240, retry_503=False)
                if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable" and time.monotonic() < end:
                    time.sleep(15)
                    continue
                break
            sid = made.get("sandbox_id") if isinstance(made, dict) else None
            if sid:
                ctx.adopt(sid)
            if code != 201 or made.get("cdp_access") != "restricted" or not sid:
                raise Fail(f"create with a login -> {code}: cdp_access={made.get('cdp_access') if isinstance(made, dict) else None} {str(made)[:120]}")
            bid = made["id"]
            try:
                c = _Cdp(made["cdp_url"])
                c.call("Target.setDiscoverTargets", {"discover": True})
                c.call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True})
                fetch_all = c.call("Fetch.enable", {"patterns": [{"urlPattern": "*"}]}, error=True)
                contexts = c.call("Target.getBrowserContexts") or {}
                default = contexts.get("defaultBrowserContextId")
                t0 = time.monotonic()
                code, r, _ = ctx.req("POST", f"/v1/browsers/{bid}/login", {"credential": f["name"]}, timeout=180, retry_503=False)
                ctx.metric("login_ms", round((time.monotonic() - t0) * 1000))
                if code == 409 and isinstance(r, dict) and r.get("code") == "credentials_need_restricted_cdp":
                    raise Skip("this target's browser image predates the login component's filter")
                if code != 200 or not isinstance(r, dict) or r.get("status") != "no_login_form" or any(r.get("typed", {}).values()):
                    raise Fail(f"login at {SITE} -> {code}: {str(r)[:200]} (want no_login_form, nothing typed)")
                c.call("Target.getTargets")  # reads what Chromium sent meanwhile
                seen = {((e.get("params") or {}).get("targetInfo") or {}).get("browserContextId") for e in c.events} - {None}
                leaked = [e.get("method") for e in c.events if any(v in json.dumps(e) for v in _values(f))]
                ctx.metric("contexts_heard", len(seen))
                ctx.metric("events_with_values", len(leaked))
                if not (isinstance(fetch_all, dict) and "error" in fetch_all):
                    raise Fail(f"a browser-wide Fetch.enable was not refused: {str(fetch_all)[:160]}")
                if default is None or seen - {default}:
                    raise Fail(f"the agent's connection heard of a target outside the default context: {sorted(seen - {default})}")
                if leaked:
                    raise Fail(f"a value of the login reached the agent's connection in {leaked}")
                c.close()
            finally:
                code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            if code != 200:
                raise Fail(f"delete -> {code}: {str(b)[:160]}")
