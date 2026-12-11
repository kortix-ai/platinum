"""A browser template captured with flags.browser_proxy_prestart on holds its CDP proxy already started.

A restored browser used to start node for its CDP proxy beside Chromium on the guest's vCPUs, and its create waited
for that proxy to listen: ~350 ms of a cold create on a busy us-east host (2026-12-11, restore end to the proxy
listening), 218-603 ms on Dev ([browser-timing] ready=). With the flag on, the builder starts the proxy before its
capture hold and the proxy parks at its first statement (guest/cdp-proxy.cjs); a restored browser's supervisor hands
it the create's whole env and releases it where a cold boot would start it (image.ts PROXY_PRESTART).

With the operator credential and host access: the flag is switched on (and put back after), the browser template is
recaptured on every host of the target (a fresh browser may land on any of them), and once every host holds a capture
made after the flag went on, a fresh browser (console_events, which no warm-pool bucket serves) must log that its proxy
was released from the prestart, and must answer CDP through it.
"""
import re
import shlex
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _Cdp, _create_running, _operator_key, browsers_on, failure_metric

FLAG = "flags.browser_proxy_prestart"
CAPTURE_WAIT_S = 900
HOST_ID = ("cat /var/lib/platinum/host-id 2>/dev/null || cat /etc/platinum/host-id 2>/dev/null || "
           "sed -n 's/^HOST_ID=//p' /etc/platinum/host.env 2>/dev/null | head -1")
RELEASED = "[cdp-proxy] released from prestart"


def _flag(ctx, key, method, value=None):
    code, b, _ = ctx.req(method, f"/internal/admin/config/{FLAG}", {"value": value} if method == "PUT" else None,
                         retry_503=False, headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204) or (method == "PUT" and not isinstance(b, dict)):
        raise Fail(f"{method} /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")
    return b.get("old") if isinstance(b, dict) else None


def _on_host(host, keyfile, cmd):
    out = g._ssh(host, keyfile, f"sudo -n sh -c {shlex.quote(cmd)}", 60).stdout or ""
    if not out.strip():
        raise Fail(f"{host}: answered nothing to {cmd[:60]!r} (ssh or sudo failed)")
    return out.strip()


def _template_of(ctx, sid):
    def read():
        out = g.host_ssh("sudo -n journalctl -u platinum-host-agent --since '-30min' --no-pager -o cat | "
                         f"grep -F {shlex.quote(sid + ' template-hot ')} || true", timeout=60, ctx=ctx, sid=sid) or ""
        m = re.search(rf"{re.escape(sid)} template-hot (\S+)", out)
        return m.group(1) if m else None
    return g.until(read, 30, 2, f"{sid}'s template-hot line (its template) in the host-agent journal")


@check("browsers.proxy_prestart", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_proxy_prestart(ctx):
    """With flags.browser_proxy_prestart on and the browser template recaptured on every host, a fresh browser's CDP
    proxy was released from the image's prestart and answers. Needs the operator credential and host access."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"no operator credential (meta.admin_key_file) to switch {FLAG} on for the check")
    hosts = g.target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh): the check recaptures on every host")
    old = _flag(ctx, key, "PUT", True)
    flipped = int(time.time())
    try:
        with browsers_on(ctx), failure_metric(ctx):
            bid, sid, _ = _create_running(ctx, {"console_events": True})
            try:
                name = _template_of(ctx, sid)
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            tpl = name[len("stateful-"):] if name.startswith("stateful-") else name
            for host, keyfile in hosts:
                hid = _on_host(host, keyfile, HOST_ID).split()[0]
                code, b, _ = ctx.req("POST", f"/internal/admin/templates/{tpl}/capture?host={hid}", None, retry_503=False,
                                     headers={"Authorization": f"Bearer {key}"})
                if code != 202:
                    raise Fail(f"recapture of {tpl} on {hid} -> {code}: {str(b)[:160]}")

            def captured_everywhere():
                for host, keyfile in hosts:
                    out = _on_host(host, keyfile, f"stat -c %Y /var/platinum/data/snapshot-templates/{name}/meta.json 2>/dev/null || echo 0")
                    if int(out.split()[0]) < flipped:
                        return None
                return True
            g.until(captured_everywhere, CAPTURE_WAIT_S, 15, f"{name} recaptured on all {len(hosts)} hosts after the flag went on")

            bid, sid, cdp_url = _create_running(ctx, {"console_events": True})
            try:
                out, _, _ = ctx.exec(sid, ["sh", "-c", f"grep -cF {shlex.quote(RELEASED)} /var/log/pt-app.log || true"])
                if int((out or "0").strip().splitlines()[-1] or 0) < 1:
                    raise Fail(f"{sid}: no {RELEASED!r} in the guest log: its proxy was not the image's prestarted one")
                cdp = _Cdp(cdp_url, timeout=60)
                try:
                    v = cdp.call("Browser.getVersion", timeout=20)
                    if not v or "product" not in v:
                        raise Fail(f"{sid}: the prestarted proxy did not answer Browser.getVersion ({str(v)[:120]})")
                finally:
                    cdp.close()
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    except BaseException:
        try:
            _flag(ctx, key, "PUT", old) if old is not None else _flag(ctx, key, "DELETE")
        except Exception as e:  # noqa: BLE001 - the check's own failure is the one to report
            ctx.note(f"could not put {FLAG} back: {e}")
        raise
    _flag(ctx, key, "PUT", old) if old is not None else _flag(ctx, key, "DELETE")
    return {"hosts_recaptured": len(hosts)}
