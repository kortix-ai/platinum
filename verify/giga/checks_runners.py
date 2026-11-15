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


RUN_STATES = {"ok", "fail", "cancelled", "running", "queued"}


@check("runners.run_history", "meta", kind="correctness", cost="light")
def runners_run_history(ctx):
    """An org reads its runner history: the run list, the chart's summary, performance over a
    range, and each label's 7-day use. Without the runner App: 503 runners_unconfigured."""
    code, b, _ = ctx.req("GET", "/v1/runners/runs?range=1d&limit=20", retry_503=False)
    if code == 503:
        if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
            raise Fail(f"GET /v1/runners/runs -> 503 without runners_unconfigured: {str(b)[:200]}")
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict) or b.get("view") not in ("jobs", "workflows") or not isinstance(b.get("rows"), list):
        raise Fail(f"GET /v1/runners/runs -> {code}: {str(b)[:200]}")
    for r in b["rows"]:
        if r.get("state") not in RUN_STATES or not r.get("repo"):
            raise Fail(f"a run row without a state or a repository: {str(r)[:200]}")
    if not b["rows"] and b.get("empty") not in ("never", "range"):
        raise Fail(f"an empty first page without saying why: {str(b)[:200]}")
    code, s, _ = ctx.req("GET", "/v1/runners/runs/summary?range=1d", retry_503=False)
    if code != 200 or set((s or {}).get("counts", {})) != RUN_STATES:
        raise Fail(f"GET /v1/runners/runs/summary -> {code}: {str(s)[:200]}")
    if sum(s["counts"].values()) < len(b["rows"]):
        raise Fail(f"the summary counts {s['counts']} fewer than the {len(b['rows'])} rows listed")
    code, p, _ = ctx.req("GET", "/v1/runners/performance?range=7d", retry_503=False)
    if code != 200 or not isinstance(p, dict) or len(p.get("buckets") or []) != 7:
        raise Fail(f"GET /v1/runners/performance?range=7d -> {code}, want 7 daily buckets: {str(p)[:200]}")
    code, lb, _ = ctx.req("GET", "/v1/runners/labels")
    if code != 200 or any(not isinstance(l.get("jobs_7d"), int) for l in lb.get("labels", [])):
        raise Fail(f"GET /v1/runners/labels -> {code} without jobs_7d on every label: {str(lb)[:200]}")
    ctx.metric("runner_history_rows", len(b["rows"]))
    ctx.metric("runner_runs_7d", p["current"]["runs"])


@check("runners.dashboard_gate", "meta", kind="correctness", cost="light")
def runners_dashboard_gate(ctx):
    """The dashboard shows Runners exactly when the API serves it: /v1/auth/me's
    features.runnersEnabled is true if and only if GET /v1/runners/repos is not 503 runners_unconfigured."""
    code, me, _ = ctx.req("GET", "/v1/auth/me")
    if code != 200 or not isinstance(me, dict) or not isinstance(me.get("features"), dict):
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:200]}")
    on = me["features"].get("runnersEnabled")
    if not isinstance(on, bool):
        raise Fail(f"features.runnersEnabled is {on!r}, want a boolean")
    code, b, _ = ctx.req("GET", "/v1/runners/repos", retry_503=False)
    served = not (code == 503 and isinstance(b, dict) and b.get("code") == "runners_unconfigured")
    if on != served:
        raise Fail(f"runnersEnabled={on} but GET /v1/runners/repos -> {code} {str(b)[:120]}")
    ctx.metric("runners_enabled", on)
