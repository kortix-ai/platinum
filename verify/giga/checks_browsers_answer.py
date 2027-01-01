"""A managed-proxy browser's CDP right after its create answers: never a half-ready browser.

browsers.answer_at_restore: a create with {"proxy": {"type": "managed", "country": "US"}}. With
browsers.answer_at_restore off (the default) the create answers after its exit check; on, a
restored one answers before it and its CDP proxy holds every client until the check releases it
(apps/api/src/browsers/service.ts finishAfterAnswer, guest/cdp-proxy.cjs EXIT_HOLD_FILE). Either
way a client connecting the moment the create answers must get through (held, never refused),
Browser.getVersion must answer, and by then the browser must read running with the exit its check
found, the very address the guest's own traffic leaves from. Measured: the create, and create to
the first CDP answer.
"""
import json
import time

from core import Fail, Skip, check
from checks_browsers import browsers_on, failure_metric, _cdp_version

# In the browser's guest: the address its traffic leaves from (through the managed exit).
_EXIT_IP_JS = r'''
require('https').get('https://api.ipify.org/?format=json', { headers: { 'user-agent': 'curl/8.5.0' } }, (r) => {
  let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => { console.log(b); });
}).on('error', (e) => console.log(JSON.stringify({ error: e.message })));
'''


@check("browsers.answer_at_restore", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_answer_at_restore(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve()
        t0 = time.monotonic()
        code, b, ms = ctx.req("POST", "/v1/browsers", {"name": "giga-answer", "proxy": {"type": "managed", "country": "US"}},
                              timeout=240, retry_503=False)
        if (code, b.get("code") if isinstance(b, dict) else None) in (
                (400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
            raise Skip(f"no managed proxy for this org here: {code} {b.get('code')}")
        if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is still being built on this target")
        if isinstance(b, dict) and b.get("sandbox_id"):
            ctx.adopt(b["sandbox_id"])
        if code != 201 or not isinstance(b, dict) or b.get("status") not in ("running", "starting") or not b.get("cdp_url"):
            raise Fail(f"managed create -> {code}: {str(b)[:200]}")
        try:
            ctx.metric("answer_status", b["status"])
            ctx.time("answer_create", ms)
            # At once, no retry: a held client waits, a refused one is a failure.
            _cdp_version(b["cdp_url"])
            ctx.time("answer_create_to_first_cdp", (time.monotonic() - t0) * 1000)
            # Through to Chromium means the exit check passed: the browser reads running with its exit.
            got, end = {}, time.monotonic() + 10
            while time.monotonic() < end:
                _, got, _ = ctx.req("GET", f"/v1/browsers/{b['id']}")
                if isinstance(got, dict) and got.get("status") == "running" and (got.get("proxy") or {}).get("exit_ip"):
                    break
                time.sleep(0.25)
            p = (got or {}).get("proxy") or {}
            if (got or {}).get("status") != "running":
                raise Fail(f"a client got through, then the browser read {got.get('status')!r}: {got.get('last_error')!r}")
            if p.get("country") != "US":
                raise Fail(f"the browser reads proxy {p}")
            if not p.get("exit_ip"):
                ctx.note("the exit lookup gave no address (the exit check passed through the second URL)")
                return
            out, _, _ = ctx.exec(b["sandbox_id"], "cat > /tmp/ip.js <<'JS'\n" + _EXIT_IP_JS + "\nJS\nnode /tmp/ip.js",
                                 timeout_ms=30000, check_rc=False)
            seen = json.loads((out.strip().splitlines() or ["{}"])[-1])
            if seen.get("error"):
                raise Skip(f"the address lookup from the guest failed: {seen['error']}")
            ctx.metric("answer_exit_matches", seen.get("ip") == p["exit_ip"])
            if seen.get("ip") != p["exit_ip"]:
                raise Fail(f"the guest leaves from {seen.get('ip')!r}, the browser reports exit {p['exit_ip']!r}")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
