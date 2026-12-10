"""A fresh browser's network is settled before the create answers.

A restore stamps the guest's eth0 with its own MAC (host-agent setGuestMACScript). The link bounce makes the
guest kernel create eth0's IPv6 link-local address when the link's carrier returns, and before the fix that
could happen after the create had answered: Chromium, already running in the restored snapshot, read the new
address as a network change and failed a navigation made in its first seconds with net::ERR_NETWORK_CHANGED.
Prod 2026-12-09: the address appeared after the create had returned in 5 of 7 fresh browsers (one US host,
the EU general hosts), and 3 of 6 navigations made in the first 2 s failed.

Per fresh browser (console_events, which no warm-pool bucket serves, so each is a new restore), right after
the create answers and at the same time:
  - the guest's addresses and routes are sampled 100 times, 25 ms apart (about 3 s with the exec's own cost):
    after the first sample nothing may change;
  - two navigations go out through CDP: neither may fail with ERR_NETWORK_CHANGED.
"""
import re
import threading

import gutil as g
from core import Fail, check
from checks_browsers import _Cdp, _create_running, browsers_on, failure_metric

N = 4
PAGES = ("https://example.com/", "https://www.iana.org/help/example-domains")
# 100 samples 25 ms apart (about 3 s): eth0's IPv4 address, the IPv4 and IPv6 default routes and every IPv6 address of eth0
# (/proc, so it needs nothing in the image); one line per distinct state, with its time since the watch began.
WATCH = r'''t0=$(date +%s%N); prev=""; i=0
snap() { awk '$6=="eth0" {print "v6", $1}' /proc/net/if_inet6 2>/dev/null; awk 'NR>1 && $2=="00000000" {print "v4default", $1, $3}' /proc/net/route 2>/dev/null
  awk '$1=="00000000000000000000000000000000" && $2=="00" && $10!="lo" {print "v6default", $5, $10}' /proc/net/ipv6_route 2>/dev/null
  ip -4 -o addr show dev eth0 2>/dev/null | awk '{print "v4", $4}'; }
while [ $i -lt 100 ]; do cur=$(snap | sort | tr '\n' ';'); if [ "$cur" != "$prev" ]; then echo "+$(( ($(date +%s%N)-t0)/1000000 ))ms $cur"; prev="$cur"; fi; i=$((i+1)); sleep 0.025; done'''


def _navigate_twice(cdp_url):
    """The errorText of each of two navigations made at once in a new tab ('' when it loaded)."""
    cdp = _Cdp(cdp_url, timeout=60)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        errs = []
        for url in PAGES:
            nav = cdp.call("Page.navigate", {"url": url}, session=ses, timeout=45, error=True) or {}
            errs.append(str(nav.get("errorText") or (nav.get("error") or {}).get("message") or ""))
        return errs
    finally:
        cdp.close()


@check("browsers.fresh_network_settled", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_fresh_network_settled(ctx):
    late, changed = [], []
    with browsers_on(ctx), failure_metric(ctx):
        for i in range(N):
            bid, sid, url = _create_running(ctx, {"console_events": True})
            try:
                watch = {}

                def _watch():
                    try:
                        watch["out"] = ctx.exec(sid, WATCH, check_rc=False)[0]
                    except BaseException as e:  # raised again below, in the check's own thread
                        watch["error"] = e

                t = threading.Thread(target=_watch)
                t.start()
                errs = _navigate_twice(url)
                t.join(timeout=60)
                if "error" in watch:
                    raise watch["error"]
                states = [l for l in (watch.get("out") or "").splitlines() if l.startswith("+")]
                if not states:
                    raise Fail(f"browser {i}: the address watch printed nothing")
                if len(states) > 1:
                    late.append(f"browser {i} ({sid}): {' -> '.join(s.split(' ', 1)[0] for s in states[1:])} after the first sample; "
                                f"last state {states[-1][:240]}")
                if any("ERR_NETWORK_CHANGED" in e for e in errs):
                    changed.append(f"browser {i} ({sid}): {errs}")
                ctx.note(f"browser {i}: {len(states) - 1} address/route change(s) after the create answered; navigations {errs}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if late or changed:
        raise Fail("a fresh browser's network changed after the create answered: " + "; ".join(late + changed))
    return {"browsers": N, "late_changes": 0, "network_changed_navigations": 0}


# The host-agent logs "<sbx> net settle: waited N x 25 ms for eth0's link" when its settle loop had to wait after
# the restore's verify. A link the kernel's link-watch deferred after the MAC restamp's bounce was 34-40 steps (about
# 1 s added to the create) in 55-95% of the restores of some images on every Prod host (2026-12-10); with the loop's
# carrier read it settles at its first look. A few steps are left for a guest the restore keeps busy.
SETTLE_STEPS_MAX = 4
SETTLE_LINE = re.compile(r"net settle: waited (\d+) x 25 ms")


@check("browsers.fresh_restore_no_link_wait", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_fresh_restore_no_link_wait(ctx):
    """A fresh browser's restore does not wait out the guest kernel's 1 s link-watch limit after its MAC restamp.
    Reads the host-agent journal of each browser's host (skipped on a target without host access)."""
    slow, steps = [], []
    with browsers_on(ctx), failure_metric(ctx):
        for i in range(N):
            bid, sid, _ = _create_running(ctx, {"console_events": True})
            try:
                out = g.host_ssh("sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat | "
                                 f"grep -F '{sid} net settle:' | tail -1", timeout=60, ctx=ctx, sid=sid)
                m = SETTLE_LINE.search(out or "")
                n = int(m.group(1)) if m else 0
                steps.append(n)
                if n > SETTLE_STEPS_MAX:
                    slow.append(f"browser {i} ({sid}): {n} x 25 ms")
                ctx.note(f"browser {i}: the restore's settle loop waited {n} x 25 ms")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if slow:
        raise Fail(f"a fresh browser's restore waited for eth0's link after its verify (over {SETTLE_STEPS_MAX} x 25 ms): "
                   + "; ".join(slow))
    return {"browsers": N, "settle_steps_max": max(steps or [0])}
