"""Browsers: back-to-back restores of one browser template with wake-up list refinement on.

With flags.template_hot_refine N (hosts/host-agent/cmd/host-agent/template_hot_refine.go), up to N restores of a
template image that already has its wake-up list also ask Cloud Hypervisor (patch 0012) to record the pages they
still fault on, and the host appends those to the list that every later restore replays (CH 0008/0010). A list that
named the wrong pages, or one CH could not read, would cost a restore that never comes up or a CDP endpoint that
never answers; a refining restore that never finished its recording would leave the image's recording slot taken.

So this sets the flag with the target's operator credential (without one it Skips: the flag is global and off by
default), creates REFINE_CREATES browsers one after the other, asserts that each one is running and answers
Browser.getVersion through its URL, and puts the flag back as it was. Each create's own timings go out as metrics:
on a host whose CH records, the first restores refine and the later ones replay the refined list. On a host whose CH
does not record (no patch 0012), the flag changes nothing and the check still asserts every restore comes up.
"""
import os
import time

from checks_browsers import BROWSER_CREATE_MAX_MS, _cdp_version, browsers_on, failure_metric
from core import Fail, Skip, check, clock

REFINE = 2
REFINE_CREATES = 4
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
CDP_ANSWER_TIMEOUT_S = 30
FLAG = "flags.template_hot_refine"


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _flag(ctx, admin, value):
    """Sets the flag (None: back to its default). Returns the status."""
    h = {"Authorization": f"Bearer {admin}"}
    if value is None:
        code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", retry_503=False, headers=h)
    else:
        code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False, headers=h)
    if code not in (200, 204, 404):
        raise Fail(f"{FLAG} -> {value}: {code} {str(b)[:200]}")
    return code


def _was(ctx, admin):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    rows = (b.get("config") if isinstance(b, dict) else b) or []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, dict) and row.get("key") == FLAG and row.get("source") == "db":
            return row.get("value")
    return None


@check("browsers.restore_wake_list_refine", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restore_wake_list_refine(ctx):
    """Back-to-back browser restores with wake-up list refinement on each come up and answer CDP."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("needs the operator key (meta.admin_key_file): the flag is global and off by default")
        before = _was(ctx, admin)
        try:
            _flag(ctx, admin, REFINE)
            time.sleep(SETTLE_S)
            runs = []
            for i in range(REFINE_CREATES):
                t0 = clock()
                code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-wake-refine-{i}"}, timeout=240, retry_503=False)
                create_ms = round((clock() - t0) * 1000)
                if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
                    raise Fail(f"create {i + 1} of {REFINE_CREATES} with refinement on -> {code}: {str(b)[:200]}")
                try:
                    t1 = clock()
                    if not _cdp_version(b["cdp_url"], CDP_ANSWER_TIMEOUT_S):
                        raise Fail(f"browser {i + 1} of {REFINE_CREATES} never answered Browser.getVersion in {CDP_ANSWER_TIMEOUT_S} s")
                    runs.append({"create_ms": create_ms, "cdp_ms": round((clock() - t1) * 1000)})
                    if create_ms > 2 * BROWSER_CREATE_MAX_MS:
                        raise Fail(f"create {i + 1} took {create_ms} ms with refinement on (ceiling {2 * BROWSER_CREATE_MAX_MS})")
                finally:
                    ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
            ctx.metric("wake_list_refine", runs)
        finally:
            _flag(ctx, admin, before if isinstance(before, int) and before > 0 else None)
