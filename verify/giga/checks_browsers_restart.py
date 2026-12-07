"""A Chromium restart the create asks for: the next Chromium starts at once, and the CDP proxy is back on it.

A proxy create (and a restricted one whose policy is not in force) restarts Chromium on new launch
settings: apps/api/src/browsers/proxy.ts RESTART_CHROMIUM, image.ts RESTART_CHROMIUM_CMD. The
supervisor paused one second after every Chromium exit, and the guest's CDP proxy waited a second
before it looked for the new Chromium, so every managed-proxy create paid both (Dev, 2026-12-03,
10 restored guests: kill to the next Chromium 1354 ms p50, to a client through the CDP proxy
2488 ms). Now the restart writes /run/pt-browser/restart before it kills, the supervisor starts the
next Chromium without its pause, and the CDP proxy looks again at its poll's pace.

The check drives the shipped restart, not a copy of it: a browser with the managed residential
proxy and `fingerprint: false` always restarts on its launch settings (the geo's switches and env;
no fast path skips it), through the create's own applyLaunch. In the guest it reads when the launch
files were written (just before the restart) and when the Chromium running now started: that gap
must be under RESTART_MAX_MS (the old supervisor's pause alone is 1000 ms), the create must have
restarted Chromium exactly once, and the mark must be used up. Then it kills Chromium with no
restart asked for: the next one must wait the supervisor's pause (CRASH_MIN_MS), so a Chromium that
cannot start does not spin, and a client must get through the CDP proxy again (PROXY_MAX_MS). A
target with no managed residential proxy skips (nothing there restarts on create); a guest whose
supervisor predates the change (a template that serves creates while the current one builds) is
reported and skipped.
"""
import os
import re

from checks_browsers import _record_browser_log, browsers_on, failure_metric
from core import Fail, Skip, check, clock

# Old supervisor: 1.0 s pause plus two process scans, 1292-1363 ms from the launch files to the next
# Chromium on Dev. New: 337-630 ms from the kill with the fork-per-process scans main still has
# (#3965 makes those ~5 ms), plus the exec between the files and the kill. Room for a loaded host.
RESTART_MAX_MS = 900
CRASH_MIN_MS = 900
PROXY_MAX_MS = 15000

_LAUNCH = "/var/lib/pt-browser-launch"
_KILL = 'for d in /proc/[0-9]*; do read -r n 2>/dev/null <$d/comm || n=; case $n in chromium*|chrome*) kill -9 ${d#/proc/} 2>/dev/null;; esac; done'
_MAIN_PID = ('for d in /proc/[0-9]*; do read -r n 2>/dev/null <$d/comm || n=; [ "$n" = chromium ] || continue; '
             'case "$(tr \'\\0\' \' \' <$d/cmdline 2>/dev/null)" in /usr/bin/chromium*) echo ${d#/proc/}; break;; esac; done')
# image.ts cdpProbeCmd's client: Browser.getVersion through the CDP proxy, tried every 50 ms.
_CLIENT = ("const end=Date.now()+15000;const f=()=>{let done=0;const w=new WebSocket('ws://127.0.0.1:3000/');"
           "const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}if(t)process.exit(0);"
           "Date.now()<end?setTimeout(f,50):process.exit(1)};const k=setTimeout(()=>fin(),2000);"
           "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
           "w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&r.result.product)};"
           "w.onerror=w.onclose=()=>fin()};f()")


_DEVTOOLS_UP = "curl -sf -m 1 http://127.0.0.1:9222/json/version >/dev/null 2>&1"


def guest_script(launch=_LAUNCH, proc="/proc", log="/var/log/pt-app.log", up=_DEVTOOLS_UP):
    """One exec, after the create answered: which supervisor runs; the create's restart (launch files
    written, the Chromium running now started, both as wall clock in ms; how many Chromium exits the
    supervisor logged; whether the mark is left); then an unrequested exit timed from its kill, and a
    client through the CDP proxy after it. The bracket keeps the supervisor pattern off this exec's
    own shell."""
    ms = 'echo $(( ($(date +%s%N) - t) / 1000000 ))'
    main_pid = _MAIN_PID.replace("/proc/", proc + "/")
    wait_new = (f'i=0; while :; do p=$({main_pid}); [ -n "$p" ] && [ "$p" != "$old" ] && break; '
                'i=$((i+1)); [ $i -gt 1000 ] && break; sleep 0.01; done')
    return (
        f"if grep -qae 'r[m] $R/restart' {proc}/[0-9]*/cmdline 2>/dev/null; then echo sup=new; else echo sup=old; fi\n"
        f"echo \"files_ms=$(stat -c %.3Y {launch}/flags 2>/dev/null | tr -d .)\"\n"
        # A create may answer before its Chromium does (the restored path): wait for it, up to 15 s.
        f"i=0; until [ -n \"$({main_pid})\" ] && {up}; do i=$((i+1)); [ $i -gt 750 ] && break; sleep 0.02; done\n"
        f"old=$({main_pid}); tck=$(getconf CLK_TCK); up=$(cut -d' ' -f1 {proc}/uptime); now=$(date +%s.%N)\n"
        f"[ -n \"$old\" ] && echo \"chromium_ms=$(awk -v n=$now -v u=$up -v s=$(cut -d' ' -f22 {proc}/$old/stat) -v h=$tck "
        "'BEGIN{printf \"%.0f\", (n - (u - s / h)) * 1000}')\"\n"
        f"echo \"exits=$(grep -ac 'Chromium exited' {log} 2>/dev/null)\"\n"
        "[ -e /run/pt-browser/restart ] && echo mark=left || echo mark=gone\n"
        f"t=$(date +%s%N); {_KILL}\n"
        f"( node -e \"{_CLIENT}\" && echo \"proxy_ms=$({ms})\" >/tmp/giga-restart-pp ) &\n"
        f"pc=$!\n{wait_new}; echo \"crash_spawn_ms=$({ms})\"\n"
        "wait $pc; cat /tmp/giga-restart-pp 2>/dev/null; rm -f /tmp/giga-restart-pp"
    )


def parse(out):
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"\s*(sup|mark|files_ms|chromium_ms|exits|proxy_ms|crash_spawn_ms)=(\S*)\s*", line)
        if m and m.group(2):
            got[m.group(1)] = int(m.group(2)) if m.group(2).isdigit() else m.group(2)
    if "files_ms" in got and "chromium_ms" in got:
        got["restart_ms"] = got["chromium_ms"] - got["files_ms"]
    return got


@check("browsers.restart_on_request", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restart_on_request(ctx):
    """A create's own Chromium restart starts the next Chromium at once; a crash still pauses; the CDP proxy comes back."""
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve()
        t0 = clock()
        # fingerprint false: the geo's own switches and env, so this create always restarts Chromium.
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-restart-{os.urandom(4).hex()}",
                                                         "proxy": {"type": "managed", "country": "US"}, "fingerprint": False},
                                timeout=240, retry_503=False)
        if code in (400, 402, 403) and isinstance(made, dict) and str(made.get("code", "")).startswith("residential_proxy"):
            raise Skip(f"no managed residential proxy for this org on this target ({made.get('code')}): no create restarts Chromium")
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is not ready on this target")
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create -> {code}: {str(made)[:200]}")
        ctx.time("browser_create", (clock() - t0) * 1000)
        try:
            out, _, _ = ctx.exec(sid, guest_script(), timeout_ms=60000)
            t = parse(out)
            for k in ("restart_ms", "exits", "proxy_ms", "crash_spawn_ms"):
                if k in t:
                    ctx.metric(k, t[k])
            if t.get("sup") != "new":
                raise Skip(f"served by a template from before the restart mark (launch files to the next Chromium "
                           f"{t.get('restart_ms')} ms); the current template is still building")
            if "restart_ms" not in t:
                raise Fail(f"no launch files or no Chromium after the create's restart: {str(out).strip()[:300]!r}")
            if t.get("exits") != 1:
                raise Fail(f"the create restarted Chromium {t.get('exits')} times, not once")
            if t["restart_ms"] > RESTART_MAX_MS:
                raise Fail(f"the create's restart started the next Chromium {t['restart_ms']} ms after its launch files, "
                           f"over {RESTART_MAX_MS} ms: the supervisor paused (no restart mark from proxy.ts RESTART_CHROMIUM?)")
            if t.get("mark") != "gone":
                raise Fail("the restart mark was left behind: the next crash would skip the pause")
            if t.get("crash_spawn_ms", 0) < CRASH_MIN_MS:
                raise Fail(f"a Chromium that exited by itself was started again after {t.get('crash_spawn_ms')} ms, "
                           f"under the supervisor's {CRASH_MIN_MS} ms pause")
            if t.get("proxy_ms", PROXY_MAX_MS + 1) > PROXY_MAX_MS:
                raise Fail(f"no client got through the CDP proxy within {PROXY_MAX_MS} ms after Chromium came back")
        except Fail:
            _record_browser_log(ctx, sid)
            raise
        finally:
            ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
