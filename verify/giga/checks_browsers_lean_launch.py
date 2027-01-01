"""The lean launch (flags.browser_lean_launch, org override `browserLeanLaunch`): a browser created with it starts
Chromium from the lean switch list (browsers/image.ts LEAN_ENV, LEAN_DISABLED_FEATURES): the omnibox popups as WebUI
pages are off, so no top-chrome WebUI renderer is loaded at each start.

browsers.lean_launch turns the org's `browserLeanLaunch` override on with the target's operator credential (without
one it Skips: the setting is per org and off by default), creates a browser, and checks in the guest: Chromium's own
command line has both features in --disable-features, no process runs with --top-chrome-webui, and DevTools lists no
chrome://omnibox-popup target; a page still loads. Then with the override off: the omnibox popup's WebUI is back. The
override is put back as it was.
"""
import os
import time

from core import Fail, Skip, check
from checks_browsers import _Cdp, browsers_on, failure_metric

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FEATURES = ("WebUIOmniboxPopup", "WebUIOmniboxAimPopup")  # image.ts LEAN_DISABLED_FEATURES
PAGE = "data:text/html,<title>pt lean</title><h1>pt lean</h1>"
# In the guest (node, as root; a child process has its argv in one string, so each is read joined): the browser
# process's --disable-features, how many Chromium processes are top-chrome WebUI renderers, and how many DevTools
# targets are an omnibox popup. One line each.
GUEST = r"""node -e '
const fs = require("fs");
let feats = "", webui = 0;
for (const d of fs.readdirSync("/proc")) {
  if (!/^[0-9]+$/.test(d)) continue;
  let comm = "", cmd = "";
  try { comm = fs.readFileSync("/proc/" + d + "/comm", "utf8").trim(); cmd = " " + fs.readFileSync("/proc/" + d + "/cmdline", "utf8").split("\0").join(" "); } catch { continue; }
  if (!/^chrom/.test(comm)) continue;
  if (/ --top-chrome-webui( |$)/.test(cmd)) webui++;
  if (!/ --type=/.test(cmd)) { const m = cmd.match(/ --disable-features=[^ ]*/g); if (m) feats = m.pop().trim(); }
}
fetch("http://127.0.0.1:9222/json/list").then((r) => r.json()).then((l) => {
  console.log(feats || "none"); console.log("webui " + webui); console.log("popup " + l.filter((t) => /omnibox-popup/.test(t.url)).length);
}, () => { console.log(feats || "none"); console.log("webui " + webui); });
'"""


def parse(out):
    """The guest's answer: the browser process's disabled features (None when no browser process), and the counts."""
    feats, webui, popup = None, None, None
    for line in out.splitlines():
        line = line.strip()
        if line.startswith("--disable-features="):
            feats = line[len("--disable-features="):].split(",")
        elif line.startswith("webui "):
            webui = int(line.split()[1])
        elif line.startswith("popup "):
            popup = int(line.split()[1])
    return feats, webui, popup


def verdict(on, feats, webui, popup, title):
    """What is wrong with one browser for a create with the lean launch `on`, or None."""
    if feats is None or webui is None or popup is None:
        return "the guest did not say what its Chromium runs with"
    if title != "pt lean":
        return f"a page did not load (title {title!r})"
    if "MediaRouter" in feats:
        return "the Media Router is off: a page reads that as automation"
    if on:
        missing = [f for f in FEATURES if f not in feats]
        if missing:
            return f"Chromium's --disable-features lacks {', '.join(missing)}"
        if webui or popup:
            return f"a top-chrome WebUI still runs ({webui} processes, {popup} omnibox-popup targets)"
        return None
    if any(f in feats for f in FEATURES):
        return "a browser created without the lean launch has its features off"
    if not popup:
        return "without the lean launch DevTools lists no omnibox popup: the check cannot tell the two apart"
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
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-lean-launch"}, timeout=240, retry_503=False)
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    try:
        time.sleep(3)  # Chromium's own start-up work (the WebUI it loads) is done by then
        feats, webui, popup = parse(ctx.exec(b["sandbox_id"], GUEST, check_rc=False)[0])
        cdp = _Cdp(b["cdp_url"], timeout=60)
        try:
            tid = (cdp.call("Target.createTarget", {"url": PAGE}) or {}).get("targetId")
            ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
            title = None
            for _ in range(40):
                r = cdp.call("Runtime.evaluate", {"expression": "document.title", "returnByValue": True}, session=ses, timeout=10) or {}
                title = (r.get("result") or {}).get("value")
                if title == "pt lean":
                    break
                time.sleep(0.25)
        finally:
            cdp.close()
        bad = verdict(on, feats, webui, popup, title)
        if bad:
            raise Fail(f"lean launch {'on' if on else 'off'}: {bad}")
        return {"on": on, "webui_processes": webui, "omnibox_targets": popup}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.lean_launch", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_lean_launch(ctx):
    """A browser of an org with the lean launch runs Chromium with the omnibox popups' WebUI off and no top-chrome
    WebUI renderer, and pages load; a browser without it runs them as before."""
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
            old = _patch(ctx, admin, org, {"set": {"browserLeanLaunch": True}}).get("old") or {}
            time.sleep(SETTLE_S)
            on = _browser(ctx, True)
            _patch(ctx, admin, org, {"set": {"browserLeanLaunch": False}})
            time.sleep(SETTLE_S)
            off = _browser(ctx, False)
            ctx.metric("lean_launch", [on, off])
        finally:
            if isinstance(old, dict):
                if isinstance(old.get("browserLeanLaunch"), bool):
                    _patch(ctx, admin, org, {"set": {"browserLeanLaunch": old["browserLeanLaunch"]}})
                else:
                    _patch(ctx, admin, org, {"unset": ["browserLeanLaunch"]})
