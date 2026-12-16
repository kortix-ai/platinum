"""Browsers: back-to-back restores of one browser template with wake-up list refinement on.

With flags.template_hot_refine N (hosts/host-agent/cmd/host-agent/template_hot_refine.go), up to N restores of a
template image that already has its wake-up list also ask Cloud Hypervisor (patch 0012) to record the pages they
still fault on, and the host appends those to the list that every later restore replays (CH 0008/0010). A list that
named the wrong pages, or one CH could not read, would cost a restore that never comes up or a CDP endpoint that
never answers; a refining restore whose recording never settled would keep the image's recording slot.

So this sets the flag with the target's operator credential (without one it Skips: the flag is global and off by
default; a control plane that does not know the flag fails it), creates REFINE_CREATES browsers one after the other,
asserts that each one is running and answers Browser.getVersion through its URL, and puts the flag back as it was.
Then, on the hosts' journals (Skip without host access): every create that the agent says refined
("template-hot <image> refine recording") has its recording settled ("refined by <sandbox>" or "no refinement from
<sandbox>"). A host whose CH cannot record, or an image whose refinements are spent, refines nothing and passes on
the creates alone; the metric says how many refined.
"""
import re
import time

import gutil as g
from checks_browsers import BROWSER_CREATE_MAX_MS, _cdp_version, _operator_key, browsers_on, failure_metric
from core import Fail, Skip, check, clock

REFINE = 2
REFINE_CREATES = 4
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
CDP_ANSWER_TIMEOUT_S = 30
FLAG = "flags.template_hot_refine"
READ_OK = "__journal_read__"
# template_hot_refine.go's lines: a refining restore, and every way its recording ends (template_hot.go): kept or
# not, withdrawn at a teardown before the prefault, or given up at the collector's deadline.
REFINING = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) template-hot \S+ refine recording")
SETTLED = re.compile(r"\[template-hot\] \S+: (?:refined by |no refinement from |refinement from |no list from )?(sbx_[0-9A-Za-z]+)"
                     r"(?=: | not kept| torn down before its prefault)")
# A refining restore's recording ends at its prefault (~1-3 s for a browser): its browser is kept that long, so the
# refinement is taken, not withdrawn by the teardown.
PREFAULT_S = 5


def unsettled(log, sids):
    """The sandboxes of sids the journal says refined, and those of them whose recording has no end in it."""
    refining = {m.group(1) for m in REFINING.finditer(log)} & set(sids)
    settled = {m.group(1) for m in SETTLED.finditer(log)}
    return sorted(refining), sorted(refining - settled)


def _flag(ctx, admin, value):
    """Sets the flag to value, or back to its default (None)."""
    h = {"Authorization": f"Bearer {admin}"}
    if value is None:
        code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", retry_503=False, headers=h)
        if code not in (200, 204, 404):
            raise Fail(f"DELETE {FLAG} -> {code}: {str(b)[:200]}")
        return
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False, headers=h)
    if code not in (200, 204):
        raise Fail(f"PUT {FLAG} {value} -> {code}: {str(b)[:200]} (a control plane without the flag cannot refine)")


def _was(ctx, admin):
    """The flag's stored value, or None when only its default applies."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    if code != 200:
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:200]}")
    rows = (b.get("config") if isinstance(b, dict) else b) or []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, dict) and row.get("key") == FLAG and row.get("source") == "db":
            return row.get("value")
    return None


def _journal(ctx):
    """The template-hot lines of the last 15 minutes of every target host's agent journal (the creates' sandboxes
    are gone by now, so not one host found by its VM directory)."""
    hosts = g.target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the refinement's settling is on the hosts")
    out = []
    for host, key in hosts:
        r = g._ssh(host, key, "J=$(sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat) && "
                   f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -F 'template-hot'", 60).stdout or ""
        if READ_OK not in r:
            raise Skip(f"{host}'s host-agent journal was not read (ssh or sudo refused: {r.strip()[:120]!r})")
        out.append(r)
    return "\n".join(out)


@check("browsers.restore_wake_list_refine", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restore_wake_list_refine(ctx):
    """Back-to-back browser restores with wake-up list refinement on each come up and answer CDP, and every refining
    restore's recording settles."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("needs the operator key (meta.admin_key_file): the flag is global and off by default")
        before = _was(ctx, admin)
        runs, sids = [], []
        try:
            _flag(ctx, admin, REFINE)
            time.sleep(SETTLE_S)
            for i in range(REFINE_CREATES):
                t0 = clock()
                code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-wake-refine-{i}"}, timeout=240, retry_503=False)
                create_ms = round((clock() - t0) * 1000)
                if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
                    raise Fail(f"create {i + 1} of {REFINE_CREATES} with refinement on -> {code}: {str(b)[:200]}")
                sids.append(b["sandbox_id"])
                try:
                    t1 = clock()
                    if not _cdp_version(b["cdp_url"], CDP_ANSWER_TIMEOUT_S):
                        raise Fail(f"browser {i + 1} of {REFINE_CREATES} never answered Browser.getVersion in {CDP_ANSWER_TIMEOUT_S} s")
                    runs.append({"create_ms": create_ms, "cdp_ms": round((clock() - t1) * 1000)})
                    if create_ms > 2 * BROWSER_CREATE_MAX_MS:
                        raise Fail(f"create {i + 1} took {create_ms} ms with refinement on (ceiling {2 * BROWSER_CREATE_MAX_MS})")
                    time.sleep(PREFAULT_S)
                finally:
                    ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
        finally:
            _flag(ctx, admin, before if isinstance(before, int) and before > 0 else None)
        ctx.metric("wake_list_refine", runs)
        time.sleep(5)  # a recording settles at its clone's teardown (the kill gate) or its prefault
        log = _journal(ctx)
        refined, open_ = unsettled(log, sids)
        # How many refined: 0 on a host whose CH cannot record or an image whose refinements are spent (the agent is
        # quiet then), which the creates above still cover.
        ctx.metric("wake_list_refined_creates", len(refined))
        ctx.metric("wake_list_refinements_kept", sum(1 for s in sids if f"refined by {s}:" in log))
        if open_:
            raise Fail(f"refining restores whose recording never settled: {', '.join(open_)}")

