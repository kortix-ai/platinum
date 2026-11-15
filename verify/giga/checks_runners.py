"""Runners: GitHub Actions jobs on runner machines.

The label catalog is the part every org can read whether or not the deployment has a runner
GitHub App: each `runs-on` label with its machine and its price. The repository routes need the
App; without it they must say so (503 `runners_unconfigured`) rather than fail.
"""
from core import Fail, check

VCPUS = (2, 4, 8, 16, 32)
PER_VCPU_MINUTE_USD = 0.0008


@check("runners.label_catalog", "meta", kind="correctness", cost="light")
def runners_label_catalog(ctx):
    code, b, _ = ctx.req("GET", "/v1/runners/labels")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("labels"), list):
        raise Fail(f"GET /v1/runners/labels -> {code}: {str(b)[:200]}")
    by = {l.get("label"): l for l in b["labels"] if isinstance(l, dict)}
    for v in VCPUS:
        name = f"platinum-{v}vcpu-ubuntu-2404"
        l = by.get(name)
        if l is None:
            raise Fail(f"the catalog has no {name}: {sorted(by)[:6]}")
        if l.get("vcpu") != v or l.get("memory_gb") != 4 * v:
            raise Fail(f"{name} is {l.get('vcpu')} vCPU / {l.get('memory_gb')} GB, want {v} / {4 * v}")
        price = l.get("price_per_minute_usd")
        if not isinstance(price, (int, float)) or abs(price - v * PER_VCPU_MINUTE_USD) > 1e-9:
            raise Fail(f"{name} costs {price} a minute, want {v * PER_VCPU_MINUTE_USD}")
        # A label is either runnable or says why not; never neither.
        if l.get("available") is not True and not l.get("unavailable_reason"):
            raise Fail(f"{name} is unavailable without a reason: {l}")
    ctx.metric("runner_labels", len(by))
    ctx.metric("runner_labels_available", sum(1 for l in by.values() if l.get("available") is True))

    code, b, _ = ctx.req("GET", "/v1/runners/repos", retry_503=False)
    if code == 503:
        if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
            raise Fail(f"GET /v1/runners/repos -> 503 without runners_unconfigured: {str(b)[:200]}")
        ctx.metric("runners_configured", False)
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("repos"), list):
        raise Fail(f"GET /v1/runners/repos -> {code}: {str(b)[:200]}")
    ctx.metric("runners_configured", True)


@check("runners.webhook_signature", "meta", kind="correctness", cost="light")
def runners_webhook_signature(ctx):
    """The runner App's webhook is public, so it reads nothing GitHub did not sign: an unsigned
    or wrongly signed delivery is a 401 (or 503 runners_unconfigured where no secret is set),
    and is never applied."""
    body = b'{"action":"queued","installation":{"id":1}}'
    for name, sig in (("unsigned", None), ("wrongly signed", "sha256=" + "0" * 64)):
        h = {"X-GitHub-Event": "workflow_job", "X-GitHub-Delivery": f"giga-{name.replace(' ', '-')}"}
        if sig:
            h["X-Hub-Signature-256"] = sig
        code, b, _ = ctx.req("POST", "/v1/runners/webhook/github", data=body, headers=h, retry_503=False)
        if code == 503:
            if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
                raise Fail(f"{name} delivery -> 503 without runners_unconfigured: {str(b)[:200]}")
            ctx.metric("runners_webhook_configured", False)
            ctx.note("no webhook secret on this target: asserted the unconfigured contract")
            return
        if code != 401 or not isinstance(b, dict) or b.get("code") != "bad_signature":
            raise Fail(f"{name} delivery -> {code}, want 401 bad_signature: {str(b)[:200]}")
    ctx.metric("runners_webhook_configured", True)


VM_STATES = {"creating", "booting", "idle", "busy", "reaping", "done", "failed"}


@check("runners.vm_reads", "meta", kind="correctness", cost="light")
def runners_vm_reads(ctx):
    """The org reads its runner VMs and the last day's spawn
    failures, each with a reason a customer can act on. Without the runner App: 503 runners_unconfigured."""
    code, b, _ = ctx.req("GET", "/v1/runners/vms", retry_503=False)
    if code == 503:
        if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
            raise Fail(f"GET /v1/runners/vms -> 503 without runners_unconfigured: {str(b)[:200]}")
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("vms"), list):
        raise Fail(f"GET /v1/runners/vms -> {code}: {str(b)[:200]}")
    for v in b["vms"]:
        if not isinstance(v, dict) or not v.get("runner_name") or v.get("state") not in VM_STATES:
            raise Fail(f"a runner VM without a name or a known state: {str(v)[:200]}")
    code, f, _ = ctx.req("GET", "/v1/runners/spawn-failures", retry_503=False)
    if code != 200 or not isinstance(f, dict) or not isinstance(f.get("failures"), list):
        raise Fail(f"GET /v1/runners/spawn-failures -> {code}: {str(f)[:200]}")
    for x in f["failures"]:
        if not isinstance(x, dict) or not x.get("reason") or not x.get("label"):
            raise Fail(f"a spawn failure without a reason or a label: {str(x)[:200]}")
    ctx.metric("runner_vms", len(b["vms"]))
    ctx.metric("runner_spawn_failures_24h", len(f["failures"]))
