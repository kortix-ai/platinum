"""Runners: sticky disks and debug shells.

A sticky disk is a volume per (org, repository) that a repository's jobs find as the last
successful job left it; each job mounts its own copy. A debug shell is the sandbox terminal on a
live runner VM. Both answer 503 `runners_unconfigured` on a deployment without the runner GitHub
App, which these checks assert and stop at.
"""
from core import Fail, check

COPY_STATES = {"forking", "leased", "current", "discarding", "discarded"}


def _unconfigured(ctx, code, b, what):
    if code != 503:
        return False
    if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
        raise Fail(f"{what} -> 503 without runners_unconfigured: {str(b)[:200]}")
    ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
    return True


@check("runners.sticky_disks", "meta", kind="correctness", cost="light")
def runners_sticky_disks(ctx):
    """The org reads its sticky disks and recent job copies: each disk names its repository and
    version count, each copy a known state, the current version of a disk is that disk's volume,
    and the repositories say whether each has a sticky disk."""
    code, b, _ = ctx.req("GET", "/v1/runners/sticky", retry_503=False)
    if _unconfigured(ctx, code, b, "GET /v1/runners/sticky"):
        return
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("disks"), list) or not isinstance(b.get("copies"), list):
        raise Fail(f"GET /v1/runners/sticky -> {code}: {str(b)[:200]}")
    if not str(b.get("mount_path", "")).startswith("/") or str(b["mount_path"]).startswith("/var"):
        raise Fail(f"sticky mount_path {b.get('mount_path')!r} is not a mountable absolute path")
    disks = {d.get("id"): d for d in b["disks"]}
    for d in b["disks"]:
        if not d.get("repo") or not isinstance(d.get("generation"), int) or d["generation"] < 0:
            raise Fail(f"a sticky disk without a repository or a version count: {str(d)[:200]}")
        if (d.get("volume_id") is None) != (d["generation"] == 0):
            raise Fail(f"disk {d['id']}: a volume exactly when a version was kept, got {str(d)[:200]}")
    for c in b["copies"]:
        if c.get("state") not in COPY_STATES:
            raise Fail(f"a job copy in an unknown state: {str(c)[:200]}")
        d = disks.get(c.get("disk_id"))
        if c["state"] == "current" and d and d.get("volume_id") != c.get("volume_id"):
            raise Fail(f"copy {c['id']} is current but disk {d['id']} holds {d.get('volume_id')}")
    code, r, _ = ctx.req("GET", "/v1/runners/repos", retry_503=False)
    if code != 200 or any(not isinstance(x.get("sticky_disk"), bool) or not isinstance(x.get("debug_hold_minutes"), int) for x in r.get("repos", [])):
        raise Fail(f"GET /v1/runners/repos -> {code} without sticky_disk/debug_hold_minutes on every repository: {str(r)[:200]}")
    ctx.metric("runner_sticky_disks", len(b["disks"]))
    ctx.metric("runner_sticky_copies_recent", len(b["copies"]))


@check("runners.debug_shell", "meta", kind="correctness", cost="light")
def runners_debug_shell(ctx):
    """A debug shell opens only on the org's own live runner VM: an id that is not one is a 404,
    and a live VM with a sandbox names the terminal of that sandbox."""
    code, b, _ = ctx.req("GET", "/v1/runners/vms/sbx_giga_not_a_runner/shell", retry_503=False)
    if _unconfigured(ctx, code, b, "GET /v1/runners/vms/:id/shell"):
        return
    if code != 404 or not isinstance(b, dict) or b.get("code") != "not_found":
        raise Fail(f"a shell on a sandbox that is no runner VM -> {code}, want 404 not_found: {str(b)[:200]}")
    code, h, _ = ctx.req("DELETE", "/v1/runners/vms/sbx_giga_not_a_runner/hold", retry_503=False)
    if code != 200 or not isinstance(h, dict) or h.get("released") is not False:
        raise Fail(f"releasing a hold on no runner VM -> {code}, want released=false: {str(h)[:200]}")
    code, vms, _ = ctx.req("GET", "/v1/runners/vms", retry_503=False)
    if code != 200:
        raise Fail(f"GET /v1/runners/vms -> {code}: {str(vms)[:200]}")
    live = [v for v in vms.get("vms", []) if v.get("state") in ("idle", "busy") and v.get("sandbox_id")]
    for v in live[:1]:
        code, t, _ = ctx.req("GET", f"/v1/runners/vms/{v['sandbox_id']}/shell", retry_503=False)
        if code == 409:
            continue  # its sandbox is not running right now
        if code != 200 or t.get("terminal_path") != f"/v1/sandboxes/{v['sandbox_id']}/terminal":
            raise Fail(f"shell target of live runner VM {v['sandbox_id']} -> {code}: {str(t)[:200]}")
    ctx.metric("runner_vms_shellable", len(live))
