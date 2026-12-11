"""A platform browser template captured with flags.browser_template_densify on gets a dense rootfs on its host.

Browser templates are platform templates (no org), so an org's templateDensify never reached them and their
rootfs kept the capture's holes and extents. Prod 2026-12-11: the headless template's rootfs had 2,338 extents
and one reflink of it took 144 ms (a dense capture 4 ms); a browser burst on one us-east host queued its
restores to clone= p95 1,727 ms, the kernel running the reflinks of one source one at a time. With the flag on,
seedBaker asks the host to densify every browser capture (host-agent densify.go, an O_DIRECT copy).

With the operator credential (the flag is switched on for the check and put back after) and host access:
a fresh browser (console_events, which no warm-pool bucket serves, so it is a new restore) names its template
in the host-agent journal ("<sbx> template-hot <template>"). That template must carry the page-cache-kept mark,
and, when its capture asked for densify (the densify-wanted marker, written only when the payload said so),
its rootfs must become fully allocated, the host must not have logged the densify as skipped, and a read of
the host that answers nothing fails. A template captured before the flag was on has no marker: Skip, since
only its next capture is densified.
"""
import re
import shlex

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _create_running, _operator_key, browsers_on, failure_metric

FLAG = "flags.browser_template_densify"
DENSE_WAIT_S = 900  # one 10 GiB O_DIRECT copy at idle I/O priority, behind any copy already queued
# The template dir: "<apparent bytes> <512-byte blocks> <kept|nokept> <wanted|unwanted> <copying|idle>", or "missing".
STATE = ("d=/var/platinum/data/snapshot-templates/{name}; f=$d/rootfs-template.ext4; "
         "[ -f $f ] || {{ echo missing; exit 0; }}; "
         "echo $(stat -c '%s %b' $f) $([ -f $d/page-cache-kept ] && echo kept || echo nokept) "
         "$([ -f $d/densify-wanted ] && echo wanted || echo unwanted) "
         "$([ -e $d/.rootfs-template.densify.tmp ] && echo copying || echo idle)")


def _put_flag(ctx, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _journal(ctx, sid, pattern):
    return g.host_ssh("sudo -n journalctl -u platinum-host-agent --since '-60min' --no-pager -o cat | "
                      f"grep -F {shlex.quote(pattern)} || true", timeout=60, ctx=ctx, sid=sid) or ""


def _template_of(ctx, sid):
    def read():
        m = re.search(rf"{re.escape(sid)} template-hot (\S+)", _journal(ctx, sid, f"{sid} template-hot "))
        return m.group(1) if m else None
    return g.until(read, 30, 2, f"{sid}'s template-hot line (its template) in the host-agent journal")


def _state(ctx, sid, name):
    out = (g.host_ssh(f"sudo -n sh -c {shlex.quote(STATE.format(name=name))}", timeout=60, ctx=ctx, sid=sid) or "").split()
    if not out:
        raise Fail(f"{name}: the host answered nothing about the template (ssh or sudo failed)")
    if out[0] == "missing" or len(out) != 5:
        raise Fail(f"{name}: no rootfs-template.ext4 on the host ({' '.join(out)[:120]})")
    return int(out[0]), int(out[1]) * 512, out[2] == "kept", out[3] == "wanted", out[4] == "copying"


@check("browsers.dense_template_clone", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_dense_template_clone(ctx):
    """With flags.browser_template_densify on, a fresh browser's template is a kept-cache capture whose rootfs
    becomes dense on its host (or Skip when it was captured before the flag). Needs the operator credential
    and host access."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"no operator credential (meta.admin_key_file) to switch {FLAG} on for the check")
    old = _put_flag(ctx, key, True)
    try:
        with browsers_on(ctx), failure_metric(ctx):
            bid, sid, _ = _create_running(ctx, {"console_events": True})
            try:
                name = _template_of(ctx, sid)
                apparent, allocated, kept, wanted, _ = _state(ctx, sid, name)
                if not kept:
                    raise Fail(f"{name}: the template a browser restored from has no page-cache-kept mark")
                if not wanted:
                    raise Skip(f"{name} was captured before {FLAG} was on (no densify-wanted marker): its next capture is densified")

                def dense():
                    skipped = _journal(ctx, sid, f"densify {name} skipped").strip()
                    if skipped:
                        raise Fail(f"the host skipped densifying {name}: {skipped.splitlines()[-1][:200]}")
                    a, al, _, _, copying = _state(ctx, sid, name)
                    ctx.note(f"{name}: {al >> 20} of {a >> 20} MiB allocated{' (copy in flight)' if copying else ''}")
                    return al >= a or None
                g.until(dense, DENSE_WAIT_S, 10, f"{name}'s rootfs dense on the host")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    finally:
        if old is not True:
            _put_flag(ctx, key, bool(old))
    return {"template_apparent_mib": apparent >> 20, "template_allocated_before_mib": allocated >> 20}
