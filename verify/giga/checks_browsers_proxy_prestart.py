"""A browser template captured with flags.browser_proxy_prestart on holds its CDP proxy already started.

A restored browser used to start node for its CDP proxy beside Chromium on the guest's vCPUs, and its create waited
for that proxy to listen: ~350 ms of a cold create on a busy us-east host (2026-12-11, restore end to the proxy
listening), 218-603 ms on Dev ([browser-timing] ready=). With the flag on, the builder starts the proxy before its
capture hold and the proxy parks at its first statement (guest/cdp-proxy.cjs); a restored browser's supervisor hands
it the create's whole env and releases it where a cold boot would start it (image.ts PROXY_PRESTART).

With the operator credential and host access: the flag is switched on (and put back after), the browser template is
recaptured on every host of the target (a fresh browser may land on any of them), and once every host holds a capture
made after the flag went on, fresh browsers (console_events, which no warm-pool bucket serves) are made until two of
them were restored from one host's image (their kernel boot_id). Each must log that its proxy was released from the
prestart, the first must answer CDP through it, and the two must log different samples of the proxy's draws: the
proxy draws from the kernel's pool after the release (guest/cdp-proxy.cjs kernelRandom), not from node's generators,
whose state is the image's. After the check the flag is put back and every host captures again, so no image the check
made stays prestarted.
"""
import re
import shlex
import time

import gutil as g
import core
from core import Fail, Skip, check
from checks_browsers import _Cdp, _create_running, _operator_key, browsers_on, failure_metric

FLAG = "flags.browser_proxy_prestart"
CONFIG_REFRESH_S = 25  # config.ts REFRESH_MS is 20 s: every control-plane node reads a flag change within it
CAPTURE_WAIT_S = 900
HOST_ID = ("cat /var/lib/platinum/host-id 2>/dev/null || cat /etc/platinum/host-id 2>/dev/null || "
           "sed -n 's/^HOST_ID=//p' /etc/platinum/host.env 2>/dev/null | head -1")
RELEASED = "[cdp-proxy] released from prestart sample="
MAX_CREATES = 12  # browsers land on any host, and each host captures its own image
# The guest's boot id (one per image: every restore of one image shares it) and its proxy's prestart line.
GUEST = ("for i in $(seq 1 50); do grep -aq 'cdp-proxy.*prestart' /var/log/pt-app.log && break; sleep 0.2; done; "
         "printf 'boot=%s\\n' \"$(cat /proc/sys/kernel/random/boot_id)\"; "
         "grep -a 'cdp-proxy.*prestart' /var/log/pt-app.log | tail -n 1 | sed 's/^.*\\[cdp-proxy\\]/line=[cdp-proxy]/'")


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
    """With flags.browser_proxy_prestart on and the browser template recaptured on every host, fresh browsers' CDP
    proxies were released from the image's prestart, answer, and two restores of one image drew different values.
    Needs the operator credential and host access."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"no operator credential (meta.admin_key_file) to switch {FLAG} on for the check")
    hosts = g.target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh): the check recaptures on every host")
    old = _flag(ctx, key, "PUT", True)
    # A recapture builds on whichever node takes it: wait until every node reads the flag.
    core.request_pause(ctx, CONFIG_REFRESH_S)
    flipped, tpls = int(time.time()), []
    try:
        with browsers_on(ctx), failure_metric(ctx):
            # Both browser kinds' templates: either may serve a browser once the flag is on.
            names = []
            for extra in ({}, {"headful": True}):
                bid, sid, _ = _create_running(ctx, {"console_events": True, **extra})
                try:
                    names.append(_template_of(ctx, sid))
                finally:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            tpls = [n_[len("stateful-"):] if n_.startswith("stateful-") else n_ for n_ in names]
            _recapture(ctx, key, hosts, tpls, fail=True)
            name = names[0]

            def captured_everywhere():
                for host, keyfile in hosts:
                    for n_ in names:
                        out = _on_host(host, keyfile, f"stat -c %Y /var/platinum/data/snapshot-templates/{n_}/meta.json 2>/dev/null || echo 0")
                        if int(out.split()[0]) < flipped:
                            return None
                return True
            g.until(captured_everywhere, CAPTURE_WAIT_S, 15, f"{', '.join(names)} recaptured on all {len(hosts)} hosts after the flag went on")

            seen, boots = {}, []
            for n in range(MAX_CREATES):
                bid, sid, cdp_url = _create_running(ctx, {"console_events": True})
                try:
                    out, _, _ = ctx.exec(sid, ["sh", "-c", GUEST])
                    d = dict(l.split("=", 1) for l in (out or "").splitlines() if "=" in l)
                    line = d.get("line", "")
                    if not line.startswith(RELEASED):
                        raise Fail(f"{sid}: its proxy was not released from the prestart ({line or 'no prestart line in the guest log'})")
                    if n == 0:
                        cdp = _Cdp(cdp_url, timeout=60)
                        try:
                            v = cdp.call("Browser.getVersion", timeout=20)
                            if not v or "product" not in v:
                                raise Fail(f"{sid}: the prestarted proxy did not answer Browser.getVersion ({str(v)[:120]})")
                        finally:
                            cdp.close()
                finally:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                boot, sample = d.get("boot", ""), line[len(RELEASED):]
                boots.append(boot[:8])
                if boot in seen:
                    if seen[boot] == sample:
                        raise Fail(f"two browsers restored from one image (boot_id {boot[:8]}) logged the same sample {sample}: "
                                   "the proxy's draws are the image's")
                    break
                seen[boot] = sample
            else:
                raise Fail(f"no two of {MAX_CREATES} browsers were restored from one host's image (boot ids: {boots})")
    except BaseException:
        _restore(ctx, key, old, hosts, tpls)
        raise
    _restore(ctx, key, old, hosts, tpls)
    return {"hosts_recaptured": len(hosts), "creates_to_pair": len(boots)}


def _recapture(ctx, key, hosts, tpls, fail):
    """Every host captures each template again. fail: a refused capture fails the check (else it is noted)."""
    for host, keyfile in hosts:
        try:
            hid = _on_host(host, keyfile, HOST_ID).split()[0]
        except Exception as e:  # noqa: BLE001
            if fail:
                raise
            ctx.note(f"could not read {host}'s host id: {e}")
            continue
        for tpl in tpls:
            code, b, _ = ctx.req("POST", f"/internal/admin/templates/{tpl}/capture?host={hid}", None, retry_503=False,
                                 headers={"Authorization": f"Bearer {key}"})
            if code != 202:
                if fail:
                    raise Fail(f"recapture of {tpl} on {hid} -> {code}: {str(b)[:160]}")
                ctx.note(f"could not recapture {tpl} on {hid}: {code}")


def _restore(ctx, key, old, hosts, tpls):
    """The flag back as it was; once every node reads it, every host captures the templates again (not waited for), so
    no image the check made with the flag on stays prestarted."""
    try:
        _flag(ctx, key, "PUT", old) if old is not None else _flag(ctx, key, "DELETE")
    except Exception as e:  # noqa: BLE001 - the check's own result is the one to report
        ctx.note(f"could not put {FLAG} back: {e}")
        return
    if not tpls:
        return
    core.request_pause(ctx, CONFIG_REFRESH_S)
    _recapture(ctx, key, hosts, tpls, fail=False)
