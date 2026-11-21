"""Runners: GitHub Actions jobs on runner machines.

The label catalog is the part every org can read whether or not the deployment has a runner
GitHub App: each `runs-on` label with its machine and its price. The repository routes need the
App; without it they must say so (503 `runners_unconfigured`) rather than fail.
"""
import urllib.parse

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


@check("runners.dashboard_reads", "meta", kind="correctness", cost="light")
def runners_dashboard_reads(ctx):
    """What the dashboard's Runners pages compute from holds: Get started reads `empty` on the first
    page of runs to know whether a job ever ran; Overview and Usage page through view=jobs by `next`
    and add up duration_ms, queue_ms and state per label; the saving is each label's
    hosted_price_per_minute_usd against price_per_minute_usd; median boot is ready_at minus
    create_requested_at on the org's VMs."""
    code, b, _ = ctx.req("GET", "/v1/runners/runs?limit=1&range=7d", retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "runners_unconfigured":
        ctx.metric("runners_configured", False)
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict) or "empty" not in b or "next" not in b:
        raise Fail(f"GET /v1/runners/runs?limit=1 -> {code}: want rows, next and empty, got {str(b)[:200]}")
    if b["empty"] not in (None, "never", "filters", "range"):
        raise Fail(f"runs.empty is {b['empty']!r}, want null, never, filters or range")
    if bool(b["rows"]) != (b["empty"] is None):
        raise Fail(f"runs.empty={b['empty']!r} with {len(b['rows'])} rows: empty must be null exactly when a row came back")
    code, j, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=1d&limit=50", retry_503=False)
    if code != 200 or not isinstance(j, dict) or not isinstance(j.get("rows"), list):
        raise Fail(f"GET /v1/runners/runs?view=jobs -> {code}: {str(j)[:200]}")
    want = ("id", "state", "label", "repo", "name", "created_at", "duration_ms", "queue_ms")
    for r in j["rows"]:
        miss = [k for k in want if k not in r]
        if miss:
            raise Fail(f"job row {r.get('id')} lacks {miss}")
        if r["state"] not in ("ok", "fail", "running", "queued", "cancelled"):
            raise Fail(f"job row {r['id']} state {r['state']!r} is not one the pages draw")
    if j.get("next"):
        code, j2, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=1d&limit=50&cursor=" + urllib.parse.quote(j["next"]), retry_503=False)
        if code != 200 or not isinstance(j2, dict):
            raise Fail(f"the jobs cursor did not page: {code} {str(j2)[:160]}")
        overlap = {r["id"] for r in j["rows"]} & {r["id"] for r in j2.get("rows", [])}
        if overlap:
            raise Fail(f"page two repeats jobs {sorted(overlap)[:5]}: a usage sum would count them twice")
    code, lb, _ = ctx.req("GET", "/v1/runners/labels")
    if code != 200:
        raise Fail(f"GET /v1/runners/labels -> {code}")
    for l in lb["labels"]:
        p, hp = l.get("price_per_minute_usd"), l.get("hosted_price_per_minute_usd")
        if not (isinstance(p, (int, float)) and isinstance(hp, (int, float)) and 0 < p < hp):
            raise Fail(f"{l.get('label')}: price {p!r} vs hosted {hp!r}, want 0 < price < hosted")
    code, v, _ = ctx.req("GET", "/v1/runners/vms", retry_503=False)
    if code != 200 or not isinstance(v, dict):
        raise Fail(f"GET /v1/runners/vms -> {code}")
    for vm in v["vms"]:
        if "create_requested_at" not in vm or "ready_at" not in vm:
            raise Fail(f"VM {vm.get('runner_name')} lacks create_requested_at or ready_at")
    ctx.metric("runners_configured", True)
    ctx.metric("runner_jobs_1d_page", len(j["rows"]))
