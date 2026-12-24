"""CH death evidence, only on the dedicated lane: an owned guest powers itself off,
then its real watcher report must retain the wait status in the durable admin event
and record the clean exit at warn (non-paging, not an error that groups in Better Stack).
No host credential, synthetic completion or host process is touched by the check.
"""
import time
from urllib.parse import urlparse

import gutil as g
from checks_meta import _admin_key
from checks_inference import _config_value
from core import Fail, Skip, check

FLAG = "flags.ch_exit_evidence"


@check("hosts.ch_exit_evidence", "hosts", kind="correctness", cost="destructive", serial=True)
def ch_exit_evidence(ctx):
    """Enable the diagnostic, power off only this check's guest, and read its error event;
    preserve failed-start and restore the flag even if the assertion fails."""
    if not ctx.t.meta.get("lane") or "destructive" not in ctx.t.allow or urlparse(ctx.t.api).hostname == "api.platinum.dev":
        raise Skip("dedicated destructive lane only: this check causes one owned guest to exit")
    key = _admin_key(ctx)
    if not key:
        raise Skip("needs the lane's operator credential to switch the flag and read its own event")
    headers = {"Authorization": f"Bearer {key}"}
    path = f"/internal/admin/config/{FLAG}"
    old = _config_value(ctx, key, FLAG)
    if not isinstance(old, bool):
        raise Fail("CH exit evidence has no prior boolean value")
    try:
        code, _, _ = ctx.req("PUT", path, {"value": True}, headers=headers, retry_503=False)
        if code != 200:
            raise Fail(f"enabling CH exit evidence answered HTTP {code}")
        # Config refresh 20 s plus the host's next 5 s heartbeat.
        time.sleep(30)
        sid, _ = ctx.create(name=f"pdev-krtx-3466-{ctx.run_id}")
        # Same guest-owned poweroff as isolation.sweep_failed_own_org_only. Its
        # exec transport dies with it; the durable state and event are the oracle.
        ctx.req("POST", f"/v1/sandboxes/{sid}/exec",
                {"cmd": "sync; echo o > /proc/sysrq-trigger", "timeout_ms": 10000},
                timeout=40, retry_503=False)
        end = time.monotonic() + 90
        while time.monotonic() < end:
            if g.state_of(ctx, sid) == "failed-start":
                code, rows, _ = ctx.req("GET", f"/internal/admin/sandboxes/{sid}/events", headers=headers)
                if code != 200 or not isinstance(rows, list):
                    raise Fail(f"own sandbox event read answered HTTP {code}")
                events = [e for e in rows if e.get("kind") == "ch_died"]
                if events:
                    event = events[0]
                    evidence = (event.get("context") or {}).get("chExit")
                    if event.get("severity") != "warn" or not isinstance(evidence, str) or not 1 <= len(evidence) <= 256:
                        raise Fail("clean CH exit lost its non-paging warn severity or its bounded exit evidence")
                    if "exit status" not in evidence and "signal:" not in evidence:
                        raise Fail("CH death evidence names neither a wait status nor a signal")
                    ctx.metric("retained_exit_status_fields", 1)
                    ctx.metric("exit_evidence_characters", len(evidence))
                    return
            time.sleep(1)
        raise Fail("owned guest powered off but its failed-start and ch_died evidence did not arrive within 90 s")
    finally:
        # A check deadline/cancellation must not veto its bounded teardown.
        with ctx.cleanup_phase(timeout=30):
            code, _, _ = ctx.req("PUT", path, {"value": old}, headers=headers, timeout=30, retry_503=False)
            if code != 200:
                raise Fail(f"restoring CH exit evidence flag answered HTTP {code}")
