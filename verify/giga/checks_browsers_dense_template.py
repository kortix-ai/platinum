"""A platform browser template captured with flags.browser_template_densify on gets a dense rootfs on its host.

Browser templates are platform templates (no org), so an org's templateDensify never reached them and their
rootfs kept the capture's holes and extents. Prod 2026-12-11: the headless template's rootfs had 2,338 extents
and one reflink of it took 144 ms (a dense capture 4 ms); a browser burst on one us-east host queued its
restores to clone= p95 1,727 ms, the kernel running the reflinks of one source one at a time. With the flag on,
seedBaker asks the host to densify every browser capture (host-agent densify.go: an O_DIRECT copy of a private
reflink, swapped in under the template's lock).

With the operator credential and host access: the flag is switched on for the check (and put back after), a
fresh browser names its template in the host-agent journal ("<sbx> template-hot <template>"), and that template
is recaptured on the same host (POST /internal/admin/templates/<id>/capture?host=<host>). The new capture must
carry the page-cache-kept mark and the densify-wanted marker, its rootfs must become fully allocated in at most
at most one extent per MIN_MEAN_EXTENT bytes (extent_limit), and the host must not log the densify as skipped after the flag went on. A host read that
answers nothing fails.
"""
import re
import shlex
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _create_running, _operator_key, browsers_on, failure_metric

FLAG = "flags.browser_template_densify"
CAPTURE_WAIT_S = 900   # boot, capture condition and snapshot of a browser builder
DENSE_WAIT_S = 1800    # one 10 GiB O_DIRECT copy at idle I/O priority, behind any copy already queued
# A fork's reflink walks every extent (~50 us each). A dense copy is held to one extent per MIN_MEAN_EXTENT bytes on
# average, never fewer than MIN_EXTENT_LIMIT allowed: what the data root's free space can give it (Dev XFS host 2026-12-11,
# 1 GiB with a writer beside it: 21 extents preallocated, 71-84 without). The sparse captures it replaces: ~2,300.
MIN_EXTENT_LIMIT = 64
MIN_MEAN_EXTENT = 32 << 20


def extent_limit(apparent):
    """The most extents a dense copy of `apparent` bytes may have."""
    return max(MIN_EXTENT_LIMIT, apparent // MIN_MEAN_EXTENT)

# The host's id: HOST_ID_FILE's default, the id file prod hosts carry, or HOST_ID in host.env.
HOST_ID = ("cat /var/lib/platinum/host-id 2>/dev/null || cat /etc/platinum/host-id 2>/dev/null || "
           "sed -n 's/^HOST_ID=//p' /etc/platinum/host.env 2>/dev/null | head -1")
# "<apparent bytes> <512-byte blocks> <extents> <kept|nokept> <wanted|unwanted> <meta.json mtime>", or "missing".
STATE = ("d=/var/platinum/data/snapshot-templates/{name}; f=$d/rootfs-template.ext4; "
         "[ -f $f ] && [ -f $d/meta.json ] || {{ echo missing; exit 0; }}; "
         "echo $(stat -c '%s %b' $f) $(filefrag $f | grep -oE '[0-9]+ extents? found' | cut -d' ' -f1) "
         "$([ -f $d/page-cache-kept ] && echo kept || echo nokept) "
         "$([ -f $d/densify-wanted ] && echo wanted || echo unwanted) $(stat -c %Y $d/meta.json)")


def _flag(ctx, key, method, value=None):
    code, b, _ = ctx.req(method, f"/internal/admin/config/{FLAG}", {"value": value} if method == "PUT" else None,
                         retry_503=False, headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204) or (method == "PUT" and not isinstance(b, dict)):
        raise Fail(f"{method} /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")
    return b.get("old") if isinstance(b, dict) else None


def _on(hk, cmd):
    """cmd as root on the host hk = (user@host, key): what it printed. Every command here exits 0 when it
    worked (the greps end in `|| true`), so a non-zero exit is ssh or sudo failing, reported as that."""
    r = g._ssh(hk[0], hk[1], f"sudo -n sh -c {shlex.quote(cmd)}", 60)
    if r.returncode != 0:
        raise Fail(f"{hk[0]}: {cmd[:60]!r} exited {r.returncode}: {(r.stderr or '').strip()[:200]}")
    return (r.stdout or "").strip()


def _host(hk, cmd):
    out = _on(hk, cmd)
    if not out:
        raise Fail(f"{hk[0]} answered nothing to {cmd[:60]!r} (ssh or sudo failed)")
    return out


def _template_of(hk, sid):
    def read():
        out = _on(hk, "journalctl -u platinum-host-agent --since '-30min' --no-pager -o cat | "
                      f"grep -F {shlex.quote(sid + ' template-hot ')} || true")
        m = re.search(rf"{re.escape(sid)} template-hot (\S+)", out)
        return m.group(1) if m else None
    return g.until(read, 30, 2, f"{sid}'s template-hot line (its template) in the host-agent journal")


def _state(hk, name):
    out = _host(hk, STATE.format(name=name)).split()
    if out[0] == "missing":
        return None
    if len(out) != 6:
        raise Fail(f"{name}: unexpected template state {' '.join(out)[:120]!r}")
    return {"apparent": int(out[0]), "allocated": int(out[1]) * 512, "extents": int(out[2]),
            "kept": out[3] == "kept", "wanted": out[4] == "wanted", "built": int(out[5])}


@check("browsers.dense_template_clone", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_dense_template_clone(ctx):
    """With flags.browser_template_densify on, a browser template recaptured on a host is densified there: fully
    allocated, at most one extent per MIN_MEAN_EXTENT bytes (extent_limit), never logged as skipped. Needs the operator credential and host access."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"no operator credential (meta.admin_key_file) to switch {FLAG} on for the check")
    old = _flag(ctx, key, "PUT", True)
    flipped = int(time.time())
    try:
        with browsers_on(ctx), failure_metric(ctx):
            bid, sid, _ = _create_running(ctx, {"console_events": True})
            try:
                # The browser's host, found by its VM directory while it still has one: every later command
                # runs there by address (a lookup by the deleted browser's id finds no host, 2026-12-11 gate).
                hk = g.sandbox_host(ctx, sid)
                name = _template_of(hk, sid)
                host_id = _host(hk, HOST_ID).split()[0]
                tpl = name[len("stateful-"):] if name.startswith("stateful-") else name
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            code, b, _ = ctx.req("POST", f"/internal/admin/templates/{tpl}/capture?host={host_id}", None, retry_503=False,
                                 headers={"Authorization": f"Bearer {key}"})
            if code != 202:
                raise Fail(f"recapture of {tpl} on {host_id} -> {code}: {str(b)[:160]}")

            def captured():
                st = _state(hk, name)
                return st if st and st["built"] >= flipped else None
            st = g.until(captured, CAPTURE_WAIT_S, 10, f"{name} recaptured on {host_id} after the flag went on")
            if not st["kept"]:
                raise Fail(f"{name}: the recaptured browser template has no page-cache-kept mark")
            if not st["wanted"]:
                raise Fail(f"{name}: recaptured with {FLAG} on but without the densify-wanted marker (the payload did not ask)")

            def dense():
                skipped = _on(hk, f"journalctl -u platinum-host-agent --since @{flipped} --no-pager -o cat | "
                                  f"grep -F {shlex.quote('densify ' + name + ' skipped')} || true")
                if skipped.strip():
                    raise Fail(f"the host skipped densifying {name}: {skipped.strip().splitlines()[-1][:200]}")
                cur = _state(hk, name)
                if cur:
                    ctx.note(f"{name}: {cur['allocated'] >> 20} of {cur['apparent'] >> 20} MiB allocated, {cur['extents']} extents")
                return cur if cur and cur["allocated"] >= cur["apparent"] else None
            end = g.until(dense, DENSE_WAIT_S, 15, f"{name}'s rootfs dense on {host_id}")
            limit = extent_limit(end["apparent"])
            if end["extents"] > limit:
                raise Fail(f"{name}: dense but {end['extents']} extents in {end['apparent'] >> 20} MiB (at most {limit}, one per "
                           f"{MIN_MEAN_EXTENT >> 20} MiB): a fork's reflink still walks them, unless the data root's free space is that "
                           f"fragmented (xfs_db -r -c 'freesp -s' on the host tells)")
    except BaseException:
        try:
            _flag(ctx, key, "PUT", old) if old is not None else _flag(ctx, key, "DELETE")
        except Exception as e:  # noqa: BLE001 - the check's own failure is the one to report
            ctx.note(f"could not put {FLAG} back: {e}")
        raise
    if old is not None:
        _flag(ctx, key, "PUT", old)
    else:
        _flag(ctx, key, "DELETE")
    return {"template_extents": end["extents"], "template_allocated_mib": end["allocated"] >> 20}
