"""Fast ready (flags.browser_fast_ready, org override `browserFastReady`): a browser created with it carries
PT_BROWSER_FAST_READY=1 in its guest env (browsers/image.ts FAST_READY_ENV), and its CDP proxy lets a client held for
a starting Chromium in the moment its session is on Chromium (guest/cdp-proxy.cjs part 12), not at its next 50 ms poll.

browsers.fast_ready turns the org's `browserFastReady` override on with the target's operator credential (without one
it Skips: the setting is per org and off by default), creates a browser, connects over CDP right after the create
answers (as a client does: while Chromium may still be starting), loads a page, and checks the guest env has the
setting. Then with the override off: the env does not, and the same connect and page still work. The first answer's
time after the create is kept as a metric for both (not asserted: one sample each). The override is put back.
"""
import os
import time

from core import Fail, Skip, check
from checks_browsers import _Cdp, browsers_on, failure_metric

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
PAGE = "data:text/html,<title>pt fast ready</title><h1>pt fast ready</h1>"
ENV = "PT_BROWSER_FAST_READY"  # image.ts FAST_READY_ENV
# In the guest (root): whether the create's env, as the host wrote it, has the setting.
GUEST = ["sh", "-c", f"grep -c '^{ENV}=1$' /etc/pt-env || true"]


def verdict(on, env_lines, title):
    """What is wrong with one browser for a create with fast ready `on`, or None."""
    if title != "pt fast ready":
        return f"a page did not load (title {title!r})"
    if env_lines is None:
        return "the guest did not say what its env holds"
    if on and env_lines != 1:
        return f"the guest env has {env_lines} {ENV}=1 lines, not 1"
    if not on and env_lines != 0:
        return f"a browser created without fast ready has {ENV}=1 in its env"
    return None


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _browser(ctx, on):
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-fast-ready"}, timeout=240, retry_503=False)
    answered = time.monotonic()
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    try:
        cdp = _Cdp(b["cdp_url"], timeout=60)
        try:
            cdp.call("Browser.getVersion", {})
            first_ms = round((time.monotonic() - answered) * 1000)
            tid = (cdp.call("Target.createTarget", {"url": PAGE}) or {}).get("targetId")
            ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
            title = None
            for _ in range(40):
                r = cdp.call("Runtime.evaluate", {"expression": "document.title", "returnByValue": True}, session=ses, timeout=10) or {}
                title = (r.get("result") or {}).get("value")
                if title == "pt fast ready":
                    break
                time.sleep(0.25)
        finally:
            cdp.close()
        out = ctx.exec(b["sandbox_id"], GUEST, check_rc=False)[0].strip()
        env_lines = int(out) if out.isdigit() else None
        bad = verdict(on, env_lines, title)
        if bad:
            raise Fail(f"fast ready {'on' if on else 'off'}: {bad}")
        return {"on": on, "first_answer_after_create_ms": first_ms}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.fast_ready", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_fast_ready(ctx):
    """A browser of an org with fast ready has the setting in its guest env and takes a client right after its create;
    a browser without it has no such env line and works as before."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and off by default")
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        old = None
        try:
            old = _patch(ctx, admin, org, {"set": {"browserFastReady": True}}).get("old") or {}
            time.sleep(SETTLE_S)
            on = _browser(ctx, True)
            _patch(ctx, admin, org, {"set": {"browserFastReady": False}})
            time.sleep(SETTLE_S)
            off = _browser(ctx, False)
            ctx.metric("fast_ready", [on, off])
        finally:
            if isinstance(old, dict):
                if isinstance(old.get("browserFastReady"), bool):
                    _patch(ctx, admin, org, {"set": {"browserFastReady": old["browserFastReady"]}})
                else:
                    _patch(ctx, admin, org, {"unset": ["browserFastReady"]})
