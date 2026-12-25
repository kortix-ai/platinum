"""Runners: GitHub Actions jobs on runner machines.

The label catalog is the part every org can read whether or not the deployment has a runner
GitHub App: each `runs-on` label with its machine and its price. The repository routes need the
App; without it they must say so (503 `runners_unconfigured`) rather than fail. Where the
deployment has the runner image built, a sandbox from it carries the runner and its entrypoint.

`runners.enabled` off switches the whole product off: every /v1/runners route answers 404 as if it
did not exist, /v1/auth/me says runnersEnabled false, and the webhook acknowledges a delivery
without admitting a job. Each check below asserts that off contract when it finds it.
"""
import json
import os
import re
import time
import urllib.parse

import gutil as g
from core import Fail, Skip, check

SWITCH = "runners.enabled"
SWITCH_S = 90   # the config refresh is ~20 s on every control-plane instance


def _switched_off(code, b):
    """A /v1/runners answer that says Runners is switched off on this target."""
    return code == 404 and isinstance(b, dict) and b.get("code") == "not_found"

VCPUS = (2, 4, 8, 16, 32)
# The sandbox list rates (apps/api/src/config.ts pricing.*): a runner VM is billed as a sandbox,
# so a label's per-minute price is these over a minute of its size, no separate runner price.
CPU_SECOND_USD = 9e-6
RAM_GIB_SECOND_USD = 3e-6
DISK_GB_HOUR_USD = 72e-6


@check("runners.label_catalog", "meta", kind="correctness", cost="light")
def runners_label_catalog(ctx):
    code, b, _ = ctx.req("GET", "/v1/runners/labels")
    if _switched_off(code, b):
        ctx.metric("runners_switched_on", False)
        ctx.note(f"{SWITCH} is off on this target: the catalog is a 404 like every runner route")
        return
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
        price, parts, disk_gb = l.get("price_per_minute_usd"), l.get("price_breakdown_per_minute_usd"), l.get("billed_disk_gb")
        if not isinstance(price, (int, float)) or not isinstance(parts, dict) or not isinstance(disk_gb, int):
            raise Fail(f"{name} has no billed price: {l}")
        want = {"cpu": v * 60 * CPU_SECOND_USD, "memory": 4 * v * 60 * RAM_GIB_SECOND_USD}
        for k, w in want.items():
            if abs(parts.get(k, -1) - w) > 1e-9:
                raise Fail(f"{name}: {k} costs {parts.get(k)} a minute, a sandbox of its size is billed {w}")
        # Disk is billed at the VM's whole disk while disk is metered, else not at all.
        disk = parts.get("disk")
        if not isinstance(disk, (int, float)) or (disk != 0 and abs(disk - disk_gb * DISK_GB_HOUR_USD / 60) > 1e-9):
            raise Fail(f"{name}: disk costs {disk} a minute, want 0 or {disk_gb * DISK_GB_HOUR_USD / 60}")
        if abs(price - (want["cpu"] + want["memory"] + disk)) > 1e-9:
            raise Fail(f"{name} costs {price} a minute, its parts add up to {want['cpu'] + want['memory'] + disk}")
        # A label is either runnable or says why not; never neither.
        if l.get("available") is not True and not l.get("unavailable_reason"):
            raise Fail(f"{name} is unavailable without a reason: {l}")
    if not isinstance(b.get("billing_note"), str) or "per second" not in b["billing_note"]:
        raise Fail(f"the catalog does not say how its price is billed: {str(b.get('billing_note'))[:200]}")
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
        if code == 200 and isinstance(b, dict) and b.get("ignored") == "runners are switched off":
            ctx.metric("runners_webhook_configured", False)
            ctx.note(f"{SWITCH} is off and no webhook secret is set: acknowledged, nothing applied")
            return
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
    if _switched_off(code, b):
        ctx.note(f"{SWITCH} is off on this target: asserted the off contract")
        return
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
    if _switched_off(code, b):
        ctx.note(f"{SWITCH} is off on this target: asserted the off contract")
        return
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
    features.runnersEnabled is true if and only if GET /v1/runners/repos is neither 503
    runners_unconfigured nor 404 (switched off)."""
    code, me, _ = ctx.req("GET", "/v1/auth/me")
    if code != 200 or not isinstance(me, dict) or not isinstance(me.get("features"), dict):
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:200]}")
    on = me["features"].get("runnersEnabled")
    if not isinstance(on, bool):
        raise Fail(f"features.runnersEnabled is {on!r}, want a boolean")
    code, b, _ = ctx.req("GET", "/v1/runners/repos", retry_503=False)
    served = not (code == 503 and isinstance(b, dict) and b.get("code") == "runners_unconfigured") and not _switched_off(code, b)
    if on != served:
        raise Fail(f"runnersEnabled={on} but GET /v1/runners/repos -> {code} {str(b)[:120]}")
    ctx.metric("runners_enabled", on)


@check("runners.dashboard_reads", "meta", kind="correctness", cost="light")
def runners_dashboard_reads(ctx):
    """What the dashboard's Runners pages draw adds up: Get started reads `empty` on the first page of
    runs to know whether a job ever ran; Overview draws /overview and one page of view=jobs; Usage
    draws /usage, whose buckets, repositories and labels each sum to its total, with the saving equal
    to the hosted price less ours and never negative; the 7-day saving on Overview is Usage's. A month of usage
    (Analytics > Usage, Settings > Billing) adds up by day, workflow, repository and label; Rightsize's groups
    carry a hint whose suggestion is the same image; queue p50 is null until a runner has taken a job."""
    code, b, _ = ctx.req("GET", "/v1/runners/runs?limit=1&range=7d", retry_503=False)
    if _switched_off(code, b):
        ctx.metric("runners_switched_on", False)
        ctx.note(f"{SWITCH} is off on this target: asserted the off contract")
        return
    if code == 503 and isinstance(b, dict) and b.get("code") == "runners_unconfigured":
        ctx.metric("runners_configured", False)
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict) or "empty" not in b:
        raise Fail(f"GET /v1/runners/runs?limit=1 -> {code}: want rows and empty, got {str(b)[:200]}")
    if b["empty"] not in (None, "never", "filters", "range"):
        raise Fail(f"runs.empty is {b['empty']!r}, want null, never, filters or range")
    if bool(b["rows"]) != (b["empty"] is None):
        raise Fail(f"runs.empty={b['empty']!r} with {len(b['rows'])} rows: empty must be null exactly when a row came back")
    code, j, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=1d&limit=200", retry_503=False)
    if code != 200 or not isinstance(j, dict) or not isinstance(j.get("rows"), list):
        raise Fail(f"GET /v1/runners/runs?view=jobs -> {code}: {str(j)[:200]}")
    for r in j["rows"]:
        miss = [k for k in ("id", "state", "label", "repo", "name", "created_at", "duration_ms") if k not in r]
        if miss:
            raise Fail(f"job row {r.get('id')} lacks {miss}")
        if r["state"] not in ("ok", "fail", "running", "queued", "cancelled"):
            raise Fail(f"job row {r['id']} state {r['state']!r} is not one the pages draw")
    code, u, _ = ctx.req("GET", "/v1/runners/usage?range=7d", retry_503=False)
    if code != 200 or not isinstance(u, dict) or not isinstance(u.get("total"), dict):
        raise Fail(f"GET /v1/runners/usage -> {code}: {str(u)[:200]}")
    t = u["total"]
    if abs(t["saved_usd"] - (t["hosted_usd"] - t["cost_usd"])) > 0.011 or t["saved_usd"] < 0:
        raise Fail(f"usage total {t}: saved must be hosted less ours, and not negative")
    for part, rows in (("buckets", u["buckets"]), ("by_repo", u["by_repo"]), ("by_label", u["by_label"])):
        jobs, mins = sum(r["jobs"] for r in rows), sum(r["minutes"] for r in rows)
        if jobs != t["jobs"] or abs(mins - t["minutes"]) > 0.01 * len(rows) + 0.01:
            raise Fail(f"usage.{part} adds up to {jobs} jobs, {mins:.2f} min; total says {t['jobs']} jobs, {t['minutes']} min")
    code, o, _ = ctx.req("GET", "/v1/runners/overview", retry_503=False)
    if code != 200 or not isinstance(o, dict) or len(o.get("hourly") or []) != 24:
        raise Fail(f"GET /v1/runners/overview -> {code}: want 24 hourly buckets, got {str(o)[:200]}")
    if sum(o["jobs"].values()) != sum(x["ok"] + x["fail"] + x["other"] for x in o["hourly"]):
        raise Fail(f"overview jobs {o['jobs']} do not match its hourly buckets")
    if abs(o["saved_7d"]["saved_usd"] - t["saved_usd"]) > 0.011 * 2:
        raise Fail(f"overview's 7-day saving {o['saved_7d']} is not usage's {t}")
    if o["jobs"]["ok"] + o["jobs"]["fail"] + o["jobs"]["running"] == 0 and o["queue_p50_ms"] is not None:
        raise Fail(f"overview queue_p50_ms is {o['queue_p50_ms']} with no job picked up in 24h: want null until a runner takes one")
    # Analytics > Usage and Settings > Billing: one calendar month, a bucket per day, by workflow, repository and label.
    month = time.strftime("%Y-%m", time.gmtime())
    code, m, _ = ctx.req("GET", f"/v1/runners/usage?period={month}", retry_503=False)
    if code != 200 or not isinstance(m, dict) or m.get("period") != month or m.get("current") is not True:
        raise Fail(f"GET /v1/runners/usage?period={month} -> {code}: {str(m)[:200]}")
    mt = m["total"]
    for part in ("buckets", "by_repo", "by_label", "by_workflow"):
        jobs = sum(r["jobs"] for r in m[part])
        if jobs != mt["jobs"]:
            raise Fail(f"usage?period={month} {part} adds up to {jobs} jobs; total says {mt['jobs']}")
    if not 28 <= len(m["buckets"]) <= 31:
        raise Fail(f"usage?period={month} has {len(m['buckets'])} day buckets")
    code, _, _ = ctx.req("GET", "/v1/runners/usage?period=2999-01", retry_503=False)
    if code != 400:
        raise Fail(f"a future month answered {code}, want 400")
    # Rightsize: each group judged by the right-sizing rule, its suggestion a label of the same image.
    code, rs, _ = ctx.req("GET", "/v1/runners/rightsize", retry_503=False)
    if code != 200 or not isinstance(rs, dict) or not isinstance(rs.get("groups"), list):
        raise Fail(f"GET /v1/runners/rightsize -> {code}: {str(rs)[:200]}")
    for grp in rs["groups"]:
        hk = grp["hint"]["kind"]
        if hk not in ("downsize", "upsize", "ok", "unknown"):
            raise Fail(f"rightsize group {grp['name']} has hint kind {hk!r}")
        if (grp["hint"]["suggest"] is not None) != (hk in ("downsize", "upsize")):
            raise Fail(f"rightsize group {grp['name']}: {hk} with suggestion {grp['hint']['suggest']!r}")
        if grp["hint"]["suggest"] and grp["hint"]["suggest"].split("vcpu-", 1)[1] != grp["label"].split("vcpu-", 1)[1]:
            raise Fail(f"rightsize suggests {grp['hint']['suggest']} for {grp['label']}: another image")
        if hk == "downsize" and grp["monthly_usd"] is not None and grp["monthly_usd"] > 0:
            raise Fail(f"a smaller machine for {grp['name']} costs {grp['monthly_usd']} more a month")
        if grp.get("latest_job_id"):
            code, jr, _ = ctx.req("GET", f"/v1/runners/jobs/{grp['latest_job_id']}/resources", retry_503=False)
            if code != 200 or not isinstance(jr.get("points"), list):
                raise Fail(f"GET /v1/runners/jobs/{grp['latest_job_id']}/resources -> {code}: {str(jr)[:200]}")
            break
    ctx.metric("runners_configured", True)
    ctx.metric("runner_jobs_24h", sum(o["jobs"].values()))
    ctx.metric("runner_minutes_7d", t["minutes"])
    ctx.metric("rightsize_groups", len(rs["groups"]))


RUNNER_TEMPLATE = re.compile(r"^platinum-runner-2404-(?:[a-z]+-)?(\d+\.\d+\.\d+)-[0-9.]+-[0-9a-f]{8}$")

RUNNER_SPEC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runner_image_2404.json")
BUILD_WAIT_S = 2400


def _templates(ctx, query=""):
    code, b, _ = ctx.req("GET", "/v1/templates" + query)
    if code != 200:
        raise Fail(f"GET /v1/templates{query} -> {code}: {str(b)[:200]}")
    rows = b if isinstance(b, list) else (b or {}).get("templates") or (b or {}).get("data") or []
    return [t for t in rows if isinstance(t, dict)]


def _runner_template(ctx, from_spec=False):
    """The newest ready 24.04 runner template this target has, built here from the recipe if none.
    from_spec: the template of this release's own recipe (runner_image_2404.json), built if missing,
    for a check of what the recipe changed rather than of whatever image the target runs."""
    built = sorted((t for t in _templates(ctx) if t.get("state") == "ready" and RUNNER_TEMPLATE.match(str(t.get("name")))),
                   key=lambda t: str(t.get("createdAt") or t.get("created_at") or ""))
    if built and not from_spec:
        return built[-1]["name"]
    with open(RUNNER_SPEC) as f:
        spec = json.load(f)
    spec.pop("global", None)   # an org template: a tenant key cannot make a global one
    name = spec["name"]
    if not RUNNER_TEMPLATE.match(name):
        raise Fail(f"{RUNNER_SPEC} names {name!r}, which the runner template pattern does not match")
    live = [t for t in _templates(ctx, "?name=" + urllib.parse.quote(name)) if t.get("state") in ("ready", "building")]
    if live:
        tid = live[0]["id"]
    else:
        code, b, _ = ctx.req("POST", "/v1/templates/from-spec", spec, timeout=120)
        tid = b.get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not tid:
            raise Fail(f"from-spec {name} -> {code}: {str(b)[:300]}")
    def end():
        code, b, _ = ctx.req("GET", f"/v1/templates/{tid}", timeout=30)
        st = (b or {}).get("state") if code == 200 and isinstance(b, dict) else None
        if st == "failed":
            raise Fail(f"runner image build {tid} failed: {str((b or {}).get('buildLogs') or '')[-600:]}")
        return st == "ready"
    g.until(end, BUILD_WAIT_S, 15, f"runner image build {tid}")
    ctx.metric("runner_image_built_here", True)
    return name


@check("runners.image_boots", "template", cost="heavy", needs=("fleet",))
def runners_image_boots(ctx):
    """The Ubuntu 24.04 runner image (apps/api/src/runners/images/recipe.ts): a sandbox from it boots
    with the Actions runner at the version its name and image.json give, the toolchain jobs call
    without a setup-* action, and /opt/ci/run-job.sh, which refuses to start without a JIT config on
    stdin. Never registers with GitHub. Where the deployment has not built the image, the check
    builds it in its own org from the recipe's spec (runner_image_2404.json, pinned to recipe.ts by
    recipe.test.ts) and keeps it: the name carries the recipe's hash, so later runs adopt it."""
    name = _runner_template(ctx)
    version = RUNNER_TEMPLATE.match(name).group(1)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    out, _, _ = ctx.exec(sid, "cat /opt/ci/image.json")
    try:
        img = json.loads(out)
    except ValueError:
        raise Fail(f"/opt/ci/image.json is not JSON: {out[:200]!r}")
    if img.get("runner") != version or img.get("release") != "24.04" or img.get("arch") != "x64":
        raise Fail(f"{name}: image.json says {str(img)[:200]}")
    out, _, _ = ctx.exec(sid, "sudo -u runner /home/runner/actions-runner/config.sh --version")
    if out.strip() != version:
        raise Fail(f"{name}: the runner reports {out.strip()[:80]!r}, want {version}")
    ctx.exec(sid, "test -x /opt/ci/run-job.sh && grep -q '^ImageOS=ubuntu24$' /opt/ci/runner-base.env "
                  "&& docker --version && docker buildx version && docker compose version && git lfs version "
                  "&& node --version && go version && java -version && python3 --version && gh --version "
                  "&& test -e /opt/hostedtoolcache/node/" + str(img.get("node")) + "/x64.complete", timeout_ms=60000)
    out, rc, _ = ctx.exec(sid, "/opt/ci/run-job.sh </dev/null 2>&1", check_rc=False)
    if rc != 2 or "no JIT config" not in out:
        raise Fail(f"run-job.sh without a JIT config exited {rc}: {out[:200]!r}, want 2 and a refusal")
    ctx.metric("runner_version", version)


# What the image carries around the runner (recipe.ts BUILDX_SHIM, WAIT_WARM_IMAGES, the bundle).
RUNNER_DLL_PROBE = (
    "cd /home/runner/actions-runner/bin && python3 -c \""
    "import sys; b=open('Runner.Worker.dll','rb').read(); l=open('Runner.Listener.dll','rb').read(); "
    "u=lambda s: s.encode('utf-16-le'); "
    "sys.exit(0 if u('CUSTOM_ACTIONS_RESULTS_URL') in b and u('ACTIONS_RUNNER_INPUT_') in l else 1)\""
)


@check("runners.image_wiring", "template", cost="heavy", needs=("fleet",))
def runners_image_wiring(ctx):
    """What the runner image sets up around the runner (apps/api/src/runners/images): the runner build
    honours a custom results URL (so run-job.sh can point actions/cache at the host's runner cache) and
    reads its JIT config from ACTIONS_RUNNER_INPUT_JITCONFIG; the docker-buildx shim is the runner's and
    passes through to the real buildx; wait-warm-images answers at once with nothing loading; the TCP
    settings, the loopback receive-buffer program and the sticky-disk and archive scripts are in place,
    and the loopback program attaches and checks out as root. Never registers with GitHub."""
    name = _runner_template(ctx)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    out, _, _ = ctx.exec(sid, "cat /opt/ci/image.json")
    try:
        img = json.loads(out)
    except ValueError:
        raise Fail(f"/opt/ci/image.json is not JSON: {out[:200]!r}")
    flavor = img.get("runnerFlavor")
    if flavor is None:
        ctx.note(f"{name} predates the image wiring (no runnerFlavor in image.json): nothing to check")
        ctx.metric("runner_image_wiring", False)
        return
    if flavor == "falcondev":
        _, rc, _ = ctx.exec(sid, RUNNER_DLL_PROBE, check_rc=False)
        if rc != 0:
            raise Fail(f"{name}: the runner build lacks CUSTOM_ACTIONS_RESULTS_URL or ACTIONS_RUNNER_INPUT_ handling")
    ctx.exec(sid, "test -x /home/runner/.docker/cli-plugins/docker-buildx && test \"$(stat -c %U /home/runner/.docker/cli-plugins/docker-buildx)\" = runner "
                  "&& sudo -u runner -H docker buildx version && test -x /opt/ci/bin/wait-warm-images "
                  "&& test -f /opt/ci/run-job.sticky.sh && test -f /opt/ci/run-job.archive.sh "
                  "&& grep -q 'tcp_congestion_control = cubic' /etc/sysctl.d/60-ci-net.conf", timeout_ms=60000)
    out, _, _ = ctx.exec(sid, "sudo -u runner -H /opt/ci/bin/wait-warm-images 5")
    if "no warm template images loading" not in out:
        raise Fail(f"wait-warm-images with nothing loading said {out[:160]!r}")
    out, rc, _ = ctx.exec(sid, "python3 /opt/ci/loopback-rcvbuf.py 262144 && python3 /opt/ci/loopback-rcvbuf.py --check 262144 2>&1", check_rc=False)
    if rc != 0:
        raise Fail(f"loopback-rcvbuf did not attach or check out: {out[-300:]!r}")
    ctx.metric("runner_image_wiring", True)
    ctx.metric("runner_flavor", flavor)


@check("runners.api_live_and_shorthand", "meta", kind="correctness", cost="light")
def runners_api_live_and_shorthand(ctx):
    """Runner VMs from the sandbox API: GET /v1/runners/live answers the org's live runner counts
    and its limits (api_runners, api_runner_vcpus, runners), GET /v1/runners/caches lists its named
    caches, and a `runner` create that also names a field the shorthand fills (cpu) is refused
    400 runner_field_conflict before anything is made. Makes no VM. Switched off: 404."""
    code, b, _ = ctx.req("GET", "/v1/runners/labels")
    if _switched_off(code, b):
        ctx.note(f"{SWITCH} is off on this target: every runner route is a 404")
        return
    code, live, _ = ctx.req("GET", "/v1/runners/live", retry_503=False)
    if code != 200 or not isinstance(live, dict):
        raise Fail(f"GET /v1/runners/live -> {code}, wanted 200 while runners are on: {str(live)[:200]}")
    lim = live.get("limits")
    for k in ("api_runners", "runners"):
        if not isinstance(live.get(k), int) or live[k] < 0:
            raise Fail(f"GET /v1/runners/live {k} is not a count: {str(live)[:200]}")
    if not isinstance(lim, dict) or not all(isinstance(lim.get(k), int) and lim[k] >= 1 for k in ("api_runners", "api_runner_vcpus", "runners")):
        raise Fail(f"GET /v1/runners/live limits lack api_runners, api_runner_vcpus or runners: {str(live)[:200]}")
    code, caches, _ = ctx.req("GET", "/v1/runners/caches", retry_503=False)
    if code != 200 or not isinstance(caches, dict) or not isinstance(caches.get("caches"), list):
        raise Fail(f"GET /v1/runners/caches -> {code}, wanted 200 with caches[]: {str(caches)[:200]}")
    code, r, _ = ctx.req("POST", "/v1/sandboxes", {"runner": {"size": "2vcpu"}, "cpu": 4}, retry_503=False)
    if code == 201 and isinstance(r, dict) and r.get("id"):
        ctx.req("DELETE", f"/v1/sandboxes/{r['id']}", retry_503=False)
    if code != 400 or not isinstance(r, dict) or r.get("code") != "runner_field_conflict" or r.get("fields") != ["cpu"]:
        raise Fail(f"POST /v1/sandboxes {{runner, cpu}} -> {code}, wanted 400 runner_field_conflict on cpu: {str(r)[:200]}")
    ctx.metric("api_runners_live", live["api_runners"])
    ctx.metric("api_runner_limit", lim["api_runners"])
    ctx.metric("runner_caches", len(caches["caches"]))


# run-job.sh's vsock path to the runner cache, alone, in the VM: socat from the VM's own address on
# the cache port to vsock 18060, which the host agent relays to the cache (internal/rcrelay).
# RJ: the run-job.sh to read. The probe stops the socat it started by its pid ($! in the bash that
# ran ci_cache_vsock), never with pkill -f: exec runs the probe as `sh -c <probe>`, so a pattern
# from the probe's own text matched that shell too, and pkill killed it (exit -1) before it exited 0.
CACHE_VSOCK_PROBE = (
    "rj=\"${RJ:-/opt/ci/run-job.sh}\"; command -v socat >/dev/null || { echo 'no socat'; exit 0; }; "
    "test -e /dev/vsock || { echo 'no /dev/vsock'; exit 0; }; "
    "f=\"$(sed -n '/^ci_cache_healthy() {/,/^} # ci_cache_healthy$/p; /^ci_cache_vsock() {/,/^} # ci_cache_vsock$/p' \"$rj\")\"; "
    "gw=\"$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == \"via\") { print $(i + 1); exit } }')\"; "
    "cd \"$(mktemp -d)\" && t0=$(date +%s%N); "
    "bash -c \"$f\"'\nci_cache_vsock \"$0\" 7470; echo \"rc=$?\"; kill $! 2>/dev/null' \"$gw\" 2>&1; "
    "echo \"ms=$(( ($(date +%s%N)-t0)/1000000 ))\"; true"
)


@check("runners.cache_vsock_path", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_cache_vsock_path(ctx):
    """The recipe's runner image reaches the runner cache over vsock, past the VM's NIC cap: it
    carries socat, the VM has a vsock device, and run-job.sh's ci_cache_vsock starts socat from the
    VM's own address on :7470 to vsock 18060. Where the host relays it (the host's runner cache has
    its relay socket and the host firewall admits the VM), the VM's own address answers /healthz as
    the cache; elsewhere ci_cache_vsock says so and the job falls back to the bridge. A silent miss
    (no socat, no vsock device, no source address) fails. Never registers with GitHub."""
    name = _runner_template(ctx, from_spec=True)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    out, _, _ = ctx.exec(sid, CACHE_VSOCK_PROBE, timeout_ms=60000)
    if "no socat" in out or "no /dev/vsock" in out:
        raise Fail(f"{name}: {out.strip()[:80]}; the vsock path to the runner cache cannot start")
    url = re.search(r"^http://(\d{1,3}(?:\.\d{1,3}){3}):7470/$", out, re.M)
    if "rc=0" in out and url:
        ctx.metric("runner_cache_over_vsock", True)
    elif "rc=1" in out and "no runner cache over vsock; trying the bridge" in out:
        ctx.note(f"{name}: socat started, no relay answered on this host: the job keeps the bridge")
        ctx.metric("runner_cache_over_vsock", False)
    else:
        raise Fail(f"{name}: ci_cache_vsock neither reached the cache nor fell back with a reason: {out[-300:]!r}")
    m = re.search(r"ms=(\d+)", out)
    if m:
        ctx.metric("runner_cache_vsock_probe_ms", int(m.group(1)))


# run-job.sh's runner cache code, for a probe to run alone: from `CI_CACHE_URL=` up to (not including)
# the line that calls ci_runner_cache, so its helpers come too, however many there are and however each
# one closes. A range ending at the first `}` stopped after the first helper in an image whose run-job.sh
# has them, and left ci_runner_cache undefined ("ci_runner_cache: command not found").
# test_runner_cache_probe_extract.py holds every probe that uses this to the repo's run-job.sh and to that shape.
RUN_JOB = "/opt/ci/run-job.sh"
CACHE_CODE_SED = "/^CI_CACHE_URL=$/,/^ci_runner_cache ||/{/^ci_runner_cache ||/!p}"


def cache_code(run_job=RUN_JOB):
    """Shell that sets f to run-job.sh's runner cache code (CACHE_CODE_SED)."""
    return f"f=\"$(sed -n '{CACHE_CODE_SED}' {run_job})\"; "

# run-job.sh's ci_apt_proxy, alone, as root in the VM, against a stand-in proxy on loopback that
# answers its health page with 200 (apt-cacher-ng's acng-report.html), then with it stopped.
APT_PROXY_PORT = 18142
APT_PROXY_PROBE = (
    "set -u; f=\"$(sed -n '/^ci_apt_proxy() {$/,/^}$/p' /opt/ci/run-job.sh)\"; "
    "[ -n \"$f\" ] || { echo absent; exit 0; }; "
    "w=$(mktemp -d); echo ok > $w/acng-report.html; "
    f"setsid python3 -m http.server {APT_PROXY_PORT} --bind 127.0.0.1 --directory $w >/dev/null 2>&1 & s=$!; "
    f"for i in $(seq 50); do curl -sfm1 -o /dev/null http://127.0.0.1:{APT_PROXY_PORT}/acng-report.html && break; sleep 0.1; done; "
    f"ROOT= CI_APT_PROXY=http://127.0.0.1:{APT_PROXY_PORT} bash -c \"$f\"'\nci_apt_proxy' 2>&1; "
    "echo \"conf=$(tr '\\n' ' ' < /etc/apt/apt.conf.d/00platinum-apt-proxy)\"; "
    "echo \"dump=$(apt-config dump | grep -cF 'Proxy-Auto-Detect \"/opt/ci/bin/apt-proxy-detect\"')\"; "
    "echo \"up_archive=$(/opt/ci/bin/apt-proxy-detect http://archive.ubuntu.com/ubuntu/dists/noble/InRelease)\"; "
    "echo \"up_security=$(/opt/ci/bin/apt-proxy-detect http://security.ubuntu.com/ubuntu/dists/noble-security/InRelease)\"; "
    "echo \"up_other=$(/opt/ci/bin/apt-proxy-detect http://apt.llvm.org/noble/dists/llvm-toolchain-noble/InRelease)\"; "
    "kill $s; wait $s 2>/dev/null; "
    "t0=$(date +%s%N); d=$(/opt/ci/bin/apt-proxy-detect http://archive.ubuntu.com/ubuntu/dists/noble/InRelease); "
    "echo \"down_archive=$d ms=$(( ($(date +%s%N)-t0)/1000000 ))\"; "
    "rm -f /etc/apt/apt.conf.d/00platinum-apt-proxy /opt/ci/bin/apt-proxy-detect; rm -rf $w"
)


@check("runners.apt_proxy_detect", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_apt_proxy_detect(ctx):
    """A runner VM given CI_APT_PROXY (runners.caches.aptProxy, sent by the controller) points apt at
    the host's apt proxy through Acquire::http::Proxy-Auto-Detect: the detect script names the proxy
    for the stock Ubuntu archives only while it answers its health page with 200, sends every other
    host DIRECT, and with the proxy gone answers DIRECT within about a second, so apt never fails on
    it. A stand-in proxy on the VM's loopback plays the host's. Runs on the image this tree's recipe
    builds (runner_image_2404.json's name), built here when the target lacks it: a newer-dated image
    from an older recipe has no ci_apt_proxy, and checking that one would prove nothing. Never
    registers with GitHub."""
    name = _runner_template(ctx, from_spec=True)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    out, _, _ = ctx.exec(sid, APT_PROXY_PROBE, timeout_ms=60000)
    if out.strip() == "absent":
        raise Fail(f"{name}: run-job.sh has no ci_apt_proxy, though it is the recipe's own image")
    want = f"http://127.0.0.1:{APT_PROXY_PORT}/"
    got = dict(re.findall(r"^(conf|dump|up_archive|up_security|up_other)=(.*)$", out, re.M))
    if "Proxy-Auto-Detect \"/opt/ci/bin/apt-proxy-detect\"" not in got.get("conf", "") or got.get("dump") != "1":
        raise Fail(f"{name}: apt is not pointed at the detect script: {out[-400:]!r}")
    if got.get("up_archive") != want or got.get("up_security") != want:
        raise Fail(f"{name}: with the proxy answering 200 the Ubuntu archives do not go through it: {out[-400:]!r}")
    if got.get("up_other") != "DIRECT":
        raise Fail(f"{name}: a host the proxy does not serve (apt.llvm.org) is sent through it: {out[-400:]!r}")
    m = re.search(r"^down_archive=(\S+) ms=(\d+)$", out, re.M)
    if not m or m.group(1) != "DIRECT":
        raise Fail(f"{name}: with the proxy stopped the archive is not DIRECT: {out[-400:]!r}")
    if int(m.group(2)) > 2500:
        raise Fail(f"{name}: the detect script took {m.group(2)} ms with the proxy stopped, want about 1 s at most")
    ctx.metric("apt_proxy_detect_down_ms", int(m.group(2)))


@check("runners.apt_proxy_settings", "meta", kind="correctness", cost="light")
def runners_apt_proxy_settings(ctx):
    """runners.caches takes aptProxy ("" or http://host:port) and dockerMirrorAll (a boolean): with an
    operator credential, a PUT of the current value plus an https:// proxy, a proxy with a shell
    character in it, or a non-boolean dockerMirrorAll is a 400 that names the field, and nothing is
    stored. Read-only in effect: only refused values are sent. Skip without an operator credential."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file)")
    auth = {"Authorization": f"Bearer {key}"}

    def current():
        code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers=auth)
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
        row = next((r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key") == "runners.caches"), None)
        if row is None or not isinstance(row.get("value"), dict):
            raise Fail(f"runners.caches is not an object config key here: {str(row)[:160]}")
        return row["value"]

    before = current()
    for field, bad, want in (("aptProxy", "https://10.42.0.1:3142", "aptProxy must be"),
                             ("aptProxy", "http://10.42.0.1:3142;id", "aptProxy must be"),
                             ("dockerMirrorAll", "yes", "dockerMirrorAll must be a boolean")):
        code, b, _ = ctx.req("PUT", "/internal/admin/config/runners.caches", {"value": {**before, field: bad}},
                             retry_503=False, headers=auth)
        msg = str((b or {}).get("error") if isinstance(b, dict) else b)
        if code != 400 or want not in msg:
            raise Fail(f"PUT runners.caches with {field}={bad!r} -> {code}: {msg[:200]!r}, want 400 naming {field}")
    if current() != before:
        raise Fail("a refused runners.caches value changed the stored one")
    ctx.metric("runners_caches_apt_proxy_field", True)


# The shell scripts the runner image ships (recipe.ts script()), under a root ($R: "" in the VM).
SHIPPED_SCRIPTS = ("/opt/ci/run-job.sh", "/opt/ci/run-job.sticky.sh", "/opt/ci/run-job.archive.sh",
                   "/opt/ci/run-job.git.sh", "/opt/ci/run-job.actions.sh", "/opt/ci/run-job.eslint.sh", "/opt/ci/bake-actions.sh",
                   "/opt/ci/bin/wait-warm-images", "/opt/platinum/tests/upload.sh",
                   "/opt/platinum/tests/job-completed.sh", "/home/runner/.docker/cli-plugins/docker-buildx")
# Whole-line comments after line 1 left in all of them: here-document bodies only (20 at #4039; 564 before).
SHIPPED_COMMENT_MAX = 60
SCRIPTS_PROBE = (
    "c=0; for f in " + " ".join(SHIPPED_SCRIPTS) + "; do bash -n \"$R$f\" || { echo \"parse: $f\"; exit 3; }; "
    "n=$(tail -n +2 \"$R$f\" | grep -c '^[[:space:]]*#'); c=$((c+n)); done; "
    "head -1 \"$R/opt/ci/run-job.sh\" | grep -q '^#!' || { echo 'no shebang'; exit 4; }; echo \"comments=$c\""
)


@check("runners.image_scripts_stripped", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_image_scripts_stripped(ctx):
    """The runner image this commit's recipe builds (runner_image_2404.json, built here if missing) ships
    its shell scripts without their comments (recipe.ts script(), bundle.ts stripShellComments), which
    keeps the template spec under its 100 KiB budget: every shipped script still parses (bash -n),
    run-job.sh keeps its shebang and still refuses to start without a JIT config, and at most
    SHIPPED_COMMENT_MAX whole-line '#' lines are left, all here-document bodies. Never registers with GitHub."""
    name = _runner_template(ctx, from_spec=True)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    out, rc, _ = ctx.exec(sid, "R=; " + SCRIPTS_PROBE, check_rc=False, timeout_ms=60000)
    m = re.search(r"comments=(\d+)", out)
    if rc != 0 or not m:
        raise Fail(f"{name}: a shipped script does not parse or lost its shebang (rc {rc}): {out[-300:]!r}")
    if int(m.group(1)) > SHIPPED_COMMENT_MAX:
        raise Fail(f"{name}: the shipped scripts still carry {m.group(1)} comment lines, want at most {SHIPPED_COMMENT_MAX}")
    out, rc, _ = ctx.exec(sid, "/opt/ci/run-job.sh </dev/null 2>&1", check_rc=False)
    if rc != 2 or "no JIT config" not in out:
        raise Fail(f"stripped run-job.sh without a JIT config exited {rc}: {out[:200]!r}, want 2 and a refusal")
    ctx.metric("runner_shipped_comment_lines", int(m.group(1)))


# run-job.sh's runner cache probe, alone, as root in the VM: CI_RUNNER_CACHE from the environment.
CACHE_PROBE = (
    cache_code() + "cd \"$(mktemp -d)\" && "
    "t0=$(date +%s%N); CI_RUNNER_CACHE=0 bash -c \"$f\"'\nci_runner_cache' 2>&1; echo \"ms=$(( ($(date +%s%N)-t0)/1000000 ))\""
)


@check("runners.cache_probe_skip", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_cache_probe_skip(ctx):
    """A runner VM told CI_RUNNER_CACHE=0 (the controller sends it after the JIT config when the VM's
    host drops guest connections to :7470, runners/caches.ts runnerCacheSwitch) skips run-job.sh's
    runner cache probe: one log line and no wait, where a probe on such a host waits about 6.9 s.
    run-job.sh must also take the key on stdin. Never registers with GitHub."""
    name = _runner_template(ctx, from_spec=True)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    _, rc, _ = ctx.exec(sid, "grep -q 'CI_RUNNER_CACHE=\\*|' /opt/ci/run-job.sh", check_rc=False)
    if rc != 0:
        raise Fail(f"{name}: run-job.sh does not take CI_RUNNER_CACHE on stdin")
    out, _, _ = ctx.exec(sid, CACHE_PROBE, timeout_ms=30000)
    m = re.search(r"ms=(\d+)", out)
    if "CI_RUNNER_CACHE=0: no runner cache probe" not in out or not m:
        raise Fail(f"{name}: CI_RUNNER_CACHE=0 did not skip the probe: {out[-300:]!r}")
    if int(m.group(1)) > 1000:
        raise Fail(f"{name}: the skipped probe still took {m.group(1)} ms")
    ctx.metric("runner_cache_probe_skipped_ms", int(m.group(1)))


# run-job.sticky.sh's ci_sticky_never_kept, alone, as root in the VM, on a job file per case as the
# JOB_STARTED hook writes it: what it prints is why the job's disk copy is skipped (empty: committed).
STICKY_NEVER_KEPT = r"""d="$(mktemp -d)"; mkdir -p "$d/var/lib/ci/sticky"
c() { printf '%s\n' "$@" > "$d/var/lib/ci/sticky/job"; printf '%s=' "$1"; RUN_JOB_ROOT="$d" bash -c '. /opt/ci/run-job.sticky.sh; ci_sticky_never_kept'; echo; }
c pr event=pull_request repo=o/r repo_id=1 head_repo=o/r head_repo_id=1 ref=refs/pull/7/merge default_branch=main
c branch event=push repo=o/r repo_id=1 ref=refs/heads/feature default_branch=main
c main event=push repo=o/r repo_id=1 ref=refs/heads/main default_branch=main
c fork event=pull_request repo=o/r repo_id=1 head_repo=x/r head_repo_id=2 ref=refs/pull/7/merge default_branch=main
rm -rf "$d"
"""


@check("runners.sticky_skip_unkept", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_sticky_skip_unkept(ctx):
    """A runner VM on a sticky disk skips the BuildKit trim, the Docker stop and the disk commit for
    a job whose copy the sweep never promotes (runners/sticky.ts refusal): a pull request of the
    repository's own branches and a push to another branch, as well as a fork's pull request. A push
    to the default branch is still committed. Runs run-job.sticky.sh's ci_sticky_never_kept from this
    release's runner image on one job file per case. Never registers with GitHub."""
    name = _runner_template(ctx, from_spec=True)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    out, _, _ = ctx.exec(sid, STICKY_NEVER_KEPT, timeout_ms=30000)
    got = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    want = {
        "pr": "a job of event pull_request, which never writes the disk",
        "branch": "a job on feature, not the default branch main",
        "main": "",
        "fork": "a pull request from a fork (x/r)",
    }
    bad = {k: got.get(k) for k, v in want.items() if got.get(k, "?").strip() != v}
    if bad:
        expected = {k: want[k] for k in bad}
        raise Fail(f"{name}: ci_sticky_never_kept answered {bad!r}, expected {expected!r}")
    ctx.metric("sticky_skip_cases", len(want))


GIT_MIRROR_PROBE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runner_git_mirror_probe.sh")


def _spec_file(path):
    """A file of the runner image's bundle as this release's recipe builds it (runner_image_2404.json)."""
    import base64, io, tarfile
    with open(RUNNER_SPEC) as f:
        spec = json.load(f)
    for step in spec.get("steps", []):
        if step.get("op") == "copy" and step.get("dst") == "/tmp/ci-image-files.tar.gz":
            with tarfile.open(fileobj=io.BytesIO(base64.b64decode(step["content_b64"]))) as t:
                return t.extractfile(path).read()
    raise Fail(f"{RUNNER_SPEC} has no image bundle with {path}")


@check("runners.git_mirror_checkout", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_git_mirror_checkout(ctx):
    """The git warm cache in a runner VM (run-job.git.sh, CI_GIT_MIRROR=job, which organization
    runners get): nothing is downloaded at boot, a fetch of another repository asks the runner
    cache nothing, and the job's own checkout (git init with the runner's template, its token as
    an extraheader, a depth-1 fetch) asks for its repository id's mirror with that token, borrows
    it, and ends self-contained at the fetched commit. The runner cache is a stand-in on the VM's
    loopback, so nothing reaches GitHub or the host. The image's run-job.git.sh is used when it
    is this version (it names core.alternateRefsCommand), else the one this release's recipe
    bundles (runner_image_2404.json)."""
    import base64
    name = _runner_template(ctx)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    _, rc, _ = ctx.exec(sid, "grep -q alternateRefsCommand /opt/ci/run-job.git.sh", check_rc=False)
    script = "/opt/ci/run-job.git.sh"
    if rc != 0:
        body = base64.b64encode(_spec_file("opt/ci/run-job.git.sh")).decode()
        ctx.exec(sid, "base64 -d > /tmp/run-job.git.sh <<'B64'\n" + body + "\nB64")
        script = "/tmp/run-job.git.sh"
        ctx.note(f"{name} carries an older run-job.git.sh: ran the release's own copy in it")
    with open(GIT_MIRROR_PROBE, "rb") as f:
        probe = base64.b64encode(f.read()).decode()
    out, rc, _ = ctx.exec(sid, "base64 -d > /tmp/git-mirror-probe.sh <<'B64'\n" + probe + "\nB64\n"
                               f"bash /tmp/git-mirror-probe.sh {script} 2>&1", timeout_ms=120000, check_rc=False)
    if rc != 0 or not out.rstrip().endswith("ok"):
        raise Fail(f"{name}: the git warm cache checkout exited {rc}: {out[-400:]!r}")
    m = re.search(r"checkout_ms=(\d+)", out)
    ctx.metric("git_mirror_checkout_ms", int(m.group(1)) if m else None)
    ctx.metric("git_mirror_image_script", script == "/opt/ci/run-job.git.sh")


# The image's baked action archives (recipe.ts ACTION_ARCHIVES, bake-actions.sh): how many, and the
# ones that are not one gzip tar with one top-level directory (the runner refuses those).
ARCHIVE_DIR = "/opt/ci/action-archives"
ARCHIVE_PROBE = (
    "n=0; bad=; for f in " + ARCHIVE_DIR + "/*/*.tar.gz; do [ -f \"$f\" ] || continue; n=$((n+1)); "
    "t=$(tar -tzf \"$f\" 2>/dev/null | cut -d/ -f1 | sort -u | wc -l); [ \"$t\" -eq 1 ] || bad=\"$bad ${f##*/}\"; done; "
    "echo \"archives=$n bad=[$bad]\""
)
# actions/checkout v4 at the commit recipe.ts ACTION_SEEDS pins (the one this repository's workflows pin).
CHECKOUT_V4 = ARCHIVE_DIR + "/actions_checkout/11d5960a326750d5838078e36cf38b85af677262.tar.gz"
# run-job.sh's runner cache probe, alone, as root, against a port nothing listens on (refused).
REFUSED_PROBE = (
    cache_code() + "cd \"$(mktemp -d)\" && "
    "t0=$(date +%s%N); CI_RUNNER_CACHE_URL=http://127.0.0.1:1/ bash -c \"$f\"'\nci_runner_cache' 2>&1; "
    "echo \"ms=$(( ($(date +%s%N)-t0)/1000000 ))\""
)


@check("runners.action_archives_baked", "template", kind="correctness", cost="heavy", needs=("fleet",))
def runners_action_archives_baked(ctx):
    """The runner image bakes the common actions' archives (bake-actions.sh, recipe.ts ACTION_SEEDS) into
    /opt/ci/action-archives and points the runner's ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE there, so "Set up
    job" copies them instead of downloading each from codeload. Every stored archive is one gzip tar with
    one top-level directory, and actions/checkout v4 at its pinned commit is among them. In the same image
    run-job.sh's runner cache probe takes a refused port as an answer at once (no retries). The image is
    this release's own recipe (runner_image_2404.json), built if missing: the newest runner template on a
    shared target can come from another branch's recipe, whose run-job.sh this tree's probes were not
    written for. An image built before the bake says so and is not checked. Never registers with GitHub."""
    name = _runner_template(ctx, from_spec=True)
    sid, _ = ctx.create(template=name, shape=(2, 8192, 30))
    _, rc, _ = ctx.exec(sid, "test -x /opt/ci/bake-actions.sh", check_rc=False)
    if rc != 0:
        ctx.note(f"{name} predates the baked action archives (no /opt/ci/bake-actions.sh): nothing to check")
        ctx.metric("runner_action_archives", False)
        return
    _, rc, _ = ctx.exec(sid, f"grep -qx 'ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE={ARCHIVE_DIR}' /opt/ci/runner-base.env", check_rc=False)
    if rc != 0:
        raise Fail(f"{name}: runner-base.env does not point ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE at {ARCHIVE_DIR}")
    out, _, _ = ctx.exec(sid, ARCHIVE_PROBE, timeout_ms=60000)
    m = re.search(r"archives=(\d+) bad=\[(.*)\]", out)
    if not m:
        raise Fail(f"{name}: the archive probe said {out[-200:]!r}")
    if int(m.group(1)) == 0:
        raise Fail(f"{name}: no action archives in {ARCHIVE_DIR}: every seed was skipped at build time")
    if m.group(2).strip():
        raise Fail(f"{name}: archives the runner would refuse (not one top-level directory):{m.group(2)}")
    _, rc, _ = ctx.exec(sid, f"test -s {CHECKOUT_V4}", check_rc=False)
    if rc != 0:
        raise Fail(f"{name}: actions/checkout v4 at its pinned commit is not baked ({CHECKOUT_V4})")
    out, _, _ = ctx.exec(sid, REFUSED_PROBE, timeout_ms=30000)
    p = re.search(r"ms=(\d+)", out)
    if "no runner cache at" not in out or not p:
        raise Fail(f"{name}: the runner cache probe against a refused port said {out[-300:]!r}")
    if int(p.group(1)) > 500:
        raise Fail(f"{name}: a refused runner cache port still cost {p.group(1)} ms (retries)")
    ctx.metric("runner_action_archives", int(m.group(1)))
    ctx.metric("runner_cache_refused_probe_ms", int(p.group(1)))


@check("runners.cache_binding_confined", "meta", kind="correctness", cost="light")
def runners_cache_binding_confined(ctx):
    """The host-side runner cache asks the control plane which runner VM is at a guest
    address (POST /internal/hosts/<id>/runner-cache/binding) with its host's own key. The
    route exists, and an org's key gets no answer from it, neither for `self` nor for a
    named host: no tenant can map addresses to another org's VMs and repositories."""
    for host in ("self", "host_giga_probe"):
        path = f"/internal/hosts/{host}/runner-cache/binding"
        code, b, _ = ctx.req("POST", path, {"ip": "10.42.0.10"}, retry_503=False)
        if isinstance(b, dict) and "binding" in b:
            raise Fail(f"POST {path} answered a non-host key with a binding: {str(b)[:200]}")
        # 401/403 for an org key; an operator's admin key is let in and finds no runner VM
        # at the probe address of a host that does not exist (400 for `self`, which needs a
        # host key). Any other 404 is a router's: the route is not deployed here.
        handled = code in (400, 401, 403) or (code == 404 and isinstance(b, dict) and b.get("error") == "not a runner vm")
        if not handled:
            raise Fail(f"POST {path} with the run's key -> {code}: {str(b)[:200]}")
    ctx.metric("runner_cache_binding_confined", True)


@check("runners.cache_git_source_confined", "meta", kind="correctness", cost="light")
def runners_cache_git_source_confined(ctx):
    """The host-side runner cache's git warm cache asks the control plane for a repository's
    name and a contents:read token (POST /internal/hosts/<id>/runner-cache/git-source) with
    its host's own key. The route exists, and an org's key never gets a source or a token
    from it, for `self` or a named host: no tenant can mint a read token for a repository."""
    for host in ("self", "host_giga_probe"):
        path = f"/internal/hosts/{host}/runner-cache/git-source"
        code, b, _ = ctx.req("POST", path, {"orgId": "org_giga_probe", "repoId": 1}, retry_503=False)
        if isinstance(b, dict) and ("token" in b or "fullName" in b):
            raise Fail(f"POST {path} answered a non-host key with a git source: {str(b)[:200]}")
        # 401/403 for an org key; an operator's admin key is let in and gets no source for a
        # repository no VM of ran on a host that does not exist (400 for `self`, which needs
        # a host key). Any other 404 is a router's: the route is not deployed here.
        handled = code in (400, 401, 403) or (code == 404 and isinstance(b, dict) and b.get("error") == "not mirrored for this host")
        if not handled:
            raise Fail(f"POST {path} with the run's key -> {code}: {str(b)[:200]}")
    ctx.metric("runner_cache_git_source_confined", True)


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _set_switch(ctx, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{SWITCH}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{SWITCH} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _wait_labels(ctx, want_off):
    end = time.monotonic() + SWITCH_S
    while True:
        code, b, _ = ctx.req("GET", "/v1/runners/labels", retry_503=False)
        if _switched_off(code, b) == want_off and (want_off or code == 200):
            return
        if time.monotonic() > end:
            raise Fail(f"{SWITCH}={not want_off} but GET /v1/runners/labels still -> {code} after {SWITCH_S} s: {str(b)[:120]}")
        time.sleep(2)


def _assert_off(ctx):
    """Everything a customer or GitHub can reach says Runners is not there."""
    for m, p in (("GET", "/v1/runners/labels"), ("GET", "/v1/runners/repos"), ("GET", "/v1/runners/runs?limit=1"),
                 ("POST", "/v1/runners/installations/start")):
        code, b, _ = ctx.req(m, p, retry_503=False)
        if not _switched_off(code, b):
            raise Fail(f"{SWITCH} off, but {m} {p} -> {code}, want 404 not_found: {str(b)[:160]}")
    code, me, _ = ctx.req("GET", "/v1/auth/me")
    if code != 200 or (me.get("features") or {}).get("runnersEnabled") is not False:
        raise Fail(f"{SWITCH} off, but /v1/auth/me features.runnersEnabled is {(me.get('features') or {}).get('runnersEnabled')!r}")
    # GitHub signs every delivery; an unsigned one is answered 401 where a secret is set (and never
    # applied), else acknowledged. Never the 503 a switched-on deployment without a secret answers.
    code, b, _ = ctx.req("POST", "/v1/runners/webhook/github", data=b'{"action":"queued","installation":{"id":1}}',
                         headers={"X-GitHub-Event": "workflow_job", "X-GitHub-Delivery": "giga-runners-off"}, retry_503=False)
    acked = code == 200 and isinstance(b, dict) and b.get("ignored") == "runners are switched off"
    if not (acked or (code == 401 and isinstance(b, dict) and b.get("code") == "bad_signature")):
        raise Fail(f"{SWITCH} off, but an unsigned webhook delivery -> {code}: {str(b)[:160]}")


@check("runners.switch", "meta", kind="correctness", cost="light", serial=True)
def runners_switch(ctx):
    """runners.enabled is the one switch for the product. Found off: assert the off contract. Found on
    with an operator credential: switch it off, assert the off contract, switch it back on and see the
    catalog answer again, without a restart. On without a credential: Skip (nothing to flip with)."""
    code, b, _ = ctx.req("GET", "/v1/runners/labels", retry_503=False)
    if _switched_off(code, b):
        _assert_off(ctx)
        ctx.metric("runners_switched_on", False)
        ctx.note(f"{SWITCH} is off on this target: asserted the off contract only")
        return
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"{SWITCH} is on and this target gives no operator credential (meta.admin_key_file) to switch it off for the check")
    old = _set_switch(ctx, key, False)
    ctx.note(f"{SWITCH} switched off for this check (was {old!r})")
    try:
        _wait_labels(ctx, want_off=True)
        _assert_off(ctx)
    finally:
        _set_switch(ctx, key, True if old is None else bool(old))
    _wait_labels(ctx, want_off=False)
    ctx.metric("runners_switched_on", True)


# Why a job's log may not be there, each with its status: any other answer is a fault.
LOG_REASONS = {"log_unavailable": 404, "log_expired": 410, "repo_not_linked": 409, "log_not_ready": 409}


@check("runners.job_logs", "meta", kind="correctness", cost="light")
def runners_job_logs(ctx):
    """GET /v1/runners/jobs/:id/logs, as the Logs page and the run drawer read it: a malformed id is a
    400, a job the org does not hold is a 404 not_found, and the org's newest finished job answers its
    log (text, bytes, truncated) or one of the named reasons GitHub has none. ?format=text is the
    same log."""
    code, b, _ = ctx.req("GET", "/v1/runners/jobs/abc/logs", retry_503=False)
    if _switched_off(code, b):
        ctx.metric("runners_switched_on", False)
        ctx.note(f"{SWITCH} is off on this target: runners.switch asserts the off contract")
        return
    if code == 503 and isinstance(b, dict) and b.get("code") == "runners_unconfigured":
        ctx.metric("runners_configured", False)
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 400 or not isinstance(b, dict) or b.get("code") != "bad_request":
        raise Fail(f"GET /v1/runners/jobs/abc/logs -> {code}: want 400 bad_request, got {str(b)[:200]}")
    code, b, _ = ctx.req("GET", "/v1/runners/jobs/9007199254740990/logs", retry_503=False)
    if code != 404 or not isinstance(b, dict) or b.get("code") != "not_found":
        raise Fail(f"a job the org does not hold -> {code}: want 404 not_found, got {str(b)[:200]}")
    ctx.metric("runners_configured", True)
    code, j, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=7d&limit=50", retry_503=False)
    if code != 200 or not isinstance(j, dict) or not isinstance(j.get("rows"), list):
        raise Fail(f"GET /v1/runners/runs?view=jobs -> {code}: {str(j)[:200]}")
    done = [r for r in j["rows"] if r.get("kind") == "job" and r.get("status") == "completed"]
    if not done:
        ctx.metric("runner_job_log_read", False)
        ctx.note("no finished runner job in the last 7 days: asserted the id and not-found contract only")
        return
    job = done[0]
    code, b, _ = ctx.req("GET", f"/v1/runners/jobs/{job['id']}/logs", retry_503=False)
    if code != 200:
        reason = b.get("code") if isinstance(b, dict) else None
        if LOG_REASONS.get(reason) != code:
            raise Fail(f"job {job['id']}'s log -> {code} {str(b)[:200]}: want 200 or one of {LOG_REASONS}")
        ctx.metric("runner_job_log_read", False)
        ctx.note(f"job {job['id']} has no log on GitHub: {reason}")
        return
    if not isinstance(b, dict) or b.get("job_id") != job["id"] or not isinstance(b.get("text"), str):
        raise Fail(f"job {job['id']}'s log: want job_id and text, got {str(b)[:200]}")
    if not isinstance(b.get("truncated"), bool) or not isinstance(b.get("bytes"), int) or b["bytes"] < len(b["text"].encode()) - 4:
        raise Fail(f"job {job['id']}'s log: bytes {b.get('bytes')}, truncated {b.get('truncated')}, for {len(b['text'])} characters")
    tc, tb, _ = ctx.req("GET", f"/v1/runners/jobs/{job['id']}/logs?format=text", retry_503=False, raw=True)
    text = tb.decode("utf-8", "replace") if isinstance(tb, (bytes, bytearray)) else tb
    if tc != 200 or text != b["text"]:
        raise Fail(f"job {job['id']}'s log as text -> {tc}: not the log the JSON answer carries")
    ctx.metric("runner_job_log_read", True)
    ctx.metric("runner_job_log_bytes", b["bytes"])


@check("admin.runners_view", "admin", kind="correctness", cost="light")
def admin_runners_view(ctx):
    """The operator view of Runners (/internal/admin/runners/*): refused to an org key; with an
    admin token, live.json, orgs.json and abuse.json answer with their shapes, a bad range is a
    400, and the actions refuse what they cannot do (an unknown VM 404, a bad job id 400, a bad
    review 400, an unknown flag 404) without changing anything. Read-only everywhere, prod included."""
    import gutil as g
    from checks_card_links import _req
    from core import Skip

    for path in ("/internal/admin/runners/live.json", "/internal/admin/runners/orgs.json",
                 "/internal/admin/runners/abuse.json"):
        status, _, _ = _req(ctx, "GET", path, token=ctx.t.key)
        if status not in (401, 403):
            raise Fail(f"an org key on GET {path} -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusals ran")

    status, live, ms = _req(ctx, "GET", "/internal/admin/runners/live.json", token=admin)
    if status != 200 or not isinstance(live, dict):
        raise Fail(f"GET live.json -> {status}: {str(live)[:200]}")
    for k in ("health", "vms", "queue", "failures", "failure_reasons"):
        if k not in live:
            raise Fail(f"live.json lacks {k}: {sorted(live)}")
    h = live["health"]
    if not 0 <= h.get("spawn_failure_rate", -1) <= 1 or not isinstance(h.get("webhooks"), dict):
        raise Fail(f"live.json health {h!r}")
    for v in live["vms"]["live"]:
        if v.get("state") not in VM_STATES - {"done", "failed"}:
            raise Fail(f"a live VM in state {v.get('state')!r}")
    if sum(c["n"] for c in live["vms"]["by_state"]) != len(live["vms"]["live"]):
        raise Fail("live.json by_state does not add up to the live VMs")
    ctx.metric("admin_runners_live_ms", round(ms, 1))
    ctx.metric("runner_vms_live", len(live["vms"]["live"]))
    ctx.metric("runner_jobs_queued", len(live["queue"]))

    status, _, _ = _req(ctx, "GET", "/internal/admin/runners/orgs.json?range=2y", token=admin)
    if status != 400:
        raise Fail(f"orgs.json?range=2y -> {status}, wanted 400")
    status, orgs, _ = _req(ctx, "GET", "/internal/admin/runners/orgs.json?range=7d", token=admin)
    if status != 200 or not isinstance(orgs, dict) or orgs.get("range") != "7d" or not isinstance(orgs.get("orgs"), list):
        raise Fail(f"GET orgs.json -> {status}: {str(orgs)[:200]}")
    for o in orgs["orgs"]:
        # Every runner label has 2 vCPU or more.
        if o["repos_enabled"] > o["repos"] or o["job_minutes"] < 0 or o["vcpu_minutes"] + 0.05 < o["job_minutes"] * 2:
            raise Fail(f"orgs.json row does not add up: {o}")

    status, ab, _ = _req(ctx, "GET", "/internal/admin/runners/abuse.json", token=admin)
    if status != 200 or not isinstance(ab, dict) or not isinstance(ab.get("flags"), list) or not isinstance(ab.get("fork_refusals"), list):
        raise Fail(f"GET abuse.json -> {status}: {str(ab)[:200]}")
    ctx.metric("runner_abuse_flags_open", sum(1 for f in ab["flags"] if f.get("reviewed_at") is None))

    for method, path, body, want in (
        ("POST", "/internal/admin/runners/vms/sbx_giga_no_such_vm/stop", {"reason": "giga"}, 404),
        ("POST", "/internal/admin/runners/jobs/org_giga/not-a-number/resync", None, 400),
        ("POST", "/internal/admin/runners/abuse/raf_giga_none/review", {"resolution": "maybe"}, 400),
        ("POST", "/internal/admin/runners/abuse/raf_giga_none/review", {"resolution": "dismissed"}, 404),
    ):
        status, b, _ = _req(ctx, method, path, body, token=admin)
        if status != want:
            raise Fail(f"{method} {path} -> {status}, wanted {want}: {str(b)[:200]}")


def _trace_aligned(jid, t):
    """What is wrong with one job's start trace (GET /internal/admin/runners/jobs/:id/trace), or None:
    every span on the control plane's clock with its offset from the origin, and each segment the
    gap between two neighbouring spans."""
    from datetime import datetime

    def ms(s):
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000

    if t.get("traceId") != f"job-{jid}" or str(t.get("jobId")) != str(jid):
        return f"trace of job {jid} names {t.get('traceId')!r} / {t.get('jobId')!r}"
    spans, segs = t.get("spans"), t.get("segments")
    if not isinstance(spans, list) or not isinstance(segs, list) or not isinstance(t.get("clocks"), dict):
        return f"no spans, segments or clocks: {sorted(t)}"
    if t.get("job") is not None and not any(s.get("span") == "github.queued" for s in spans):
        return "a job with a row has no github.queued span"
    if spans and not t.get("origin"):
        return "spans without an origin"
    t_of = {}
    for s in spans:
        if not isinstance(s.get("t_ms"), int) or not s.get("aligned") or not s.get("source") or not s.get("clock"):
            return f"a span without t_ms, aligned, source or clock: {s}"
        if abs(ms(s["aligned"]) - ms(t["origin"]) - s["t_ms"]) > 1:
            return f"{s['span']}: t_ms {s['t_ms']} is not aligned - origin"
        t_of.setdefault(s["span"], s["t_ms"])
    for g_ in segs:
        a, b = t_of.get(g_.get("from")), t_of.get(g_.get("to"))
        if a is None or b is None or abs((b - a) - g_.get("ms", 1e9)) > 1:
            return f"segment {g_} is not the gap between its spans ({a}, {b})"
    return None


@check("runners.start_trace", "admin", kind="correctness", cost="light")
def runners_start_trace(ctx):
    """One trace per job's start (GET /internal/admin/runners/jobs/:id/trace): refused to an org key;
    with an admin token a job id that is not a number is a 400, an unknown one a 404 not_found, and
    the trace of every job the live view shows has its spans aligned on one clock and segments that
    are the gaps between them. Read-only everywhere, prod included."""
    import gutil as g
    from checks_card_links import _req
    from core import Skip

    status, _, _ = _req(ctx, "GET", "/internal/admin/runners/jobs/1/trace", token=ctx.t.key)
    if status not in (401, 403):
        raise Fail(f"an org key on GET /internal/admin/runners/jobs/1/trace -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusal ran")

    status, b, _ = _req(ctx, "GET", "/internal/admin/runners/jobs/not-a-job/trace", token=admin)
    if status != 400 or not isinstance(b, dict) or b.get("code") != "bad_request":
        raise Fail(f"GET jobs/not-a-job/trace -> {status}, wanted 400 bad_request: {str(b)[:200]}")
    status, b, _ = _req(ctx, "GET", "/internal/admin/runners/jobs/999999999999999/trace", token=admin)
    if status != 404 or not isinstance(b, dict) or b.get("code") != "not_found":
        raise Fail(f"GET the trace of an unknown job -> {status}, wanted 404 not_found: {str(b)[:200]}")

    status, live, _ = _req(ctx, "GET", "/internal/admin/runners/live.json", token=admin)
    if status != 200 or not isinstance(live, dict):
        raise Fail(f"GET live.json -> {status}: {str(live)[:200]}")
    ids = []
    for x in list(live.get("queue") or []) + list((live.get("vms") or {}).get("live") or []):
        jid = str(x.get("job_id") or "")
        if jid.isdigit() and jid not in ids:
            ids.append(jid)
    traced = 0
    for jid in ids[:5]:
        status, t, ms = _req(ctx, "GET", f"/internal/admin/runners/jobs/{jid}/trace", token=admin)
        if status != 200 or not isinstance(t, dict):
            raise Fail(f"GET the trace of live job {jid} -> {status}: {str(t)[:200]}")
        bad = _trace_aligned(jid, t)
        if bad:
            raise Fail(f"job {jid}: {bad}")
        traced += 1
        ctx.metric("runner_trace_ms", round(ms, 1))
    ctx.metric("runner_traces_checked", traced)
    if not traced:
        ctx.note("no queued or live job on this target: the refusals ran, no trace to align")


@check("runners.controller_refusals", "meta", kind="correctness", cost="light")
def runners_controller_refusals(ctx):
    """The controller never leaves a job waiting silently: a job queued for over a minute on a
    label the catalog says this org cannot run has a recorded spawn failure saying why.
    Without the runner App: 503 runners_unconfigured."""
    import datetime
    code, cat, _ = ctx.req("GET", "/v1/runners/labels")
    if code != 200:
        raise Fail(f"GET /v1/runners/labels -> {code}: {str(cat)[:200]}")
    # The catalog the refusals are judged by is the billed one: every label carries its priced breakdown and billed disk.
    if not isinstance(cat.get("billing_note"), str):
        raise Fail(f"GET /v1/runners/labels without billing_note: {str(cat)[:200]}")
    for l in cat.get("labels", []):
        if not isinstance(l.get("price_breakdown_per_minute_usd"), dict) or not isinstance(l.get("billed_disk_gb"), (int, float)):
            raise Fail(f"catalog label {l.get('label')} lacks price_breakdown_per_minute_usd or billed_disk_gb: {str(l)[:200]}")
    unavailable = {l["label"] for l in cat.get("labels", []) if l.get("available") is False}
    code, b, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=1h&status=queued&limit=200", retry_503=False)
    if code == 503:
        if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
            raise Fail(f"GET /v1/runners/runs -> 503 without runners_unconfigured: {str(b)[:200]}")
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/runners/runs -> {code}: {str(b)[:200]}")
    now = datetime.datetime.now(datetime.timezone.utc)
    age = lambda iso: (now - datetime.datetime.fromisoformat(iso.replace("Z", "+00:00"))).total_seconds()
    waiting = [r for r in b.get("rows", []) if r.get("kind") == "job" and r.get("label") in unavailable and age(r["created_at"]) > 60]
    code, f, _ = ctx.req("GET", "/v1/runners/spawn-failures", retry_503=False)
    if code != 200:
        raise Fail(f"GET /v1/runners/spawn-failures -> {code}: {str(f)[:200]}")
    refused = {x.get("job_id") for x in f.get("failures", [])}
    silent = [r["id"] for r in waiting if r["id"] not in refused]
    if silent:
        raise Fail(f"{len(silent)} queued job(s) on a label this org cannot run have no recorded refusal: {silent[:5]}")
    ctx.metric("runner_jobs_waiting_on_unavailable_labels", len(waiting))


# The controller's safety poll closes a job GitHub will never run: one still queued past GitHub's
# 24 h queue limit (GitHub cancels it), or whose run already completed. It polls every 60 s, so a
# job queued for longer than the limit plus a few polls is one it missed.
GHOST_LIMIT_S = 24 * 3600 + 5 * 60


@check("runners.no_ghost_queued_jobs", "meta", kind="correctness", cost="light")
def runners_no_ghost_queued_jobs(ctx):
    """No runner job is still queued past GitHub's 24-hour queue limit: the controller's safety
    poll closes such a ghost as cancelled, so it never counts as demand for a runner VM.
    Without the runner App: 503 runners_unconfigured; switched off: 404."""
    import datetime
    code, b, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=7d&status=queued&limit=200", retry_503=False)
    if _switched_off(code, b):
        ctx.metric("runners_switched_on", False)
        ctx.note(f"{SWITCH} is off on this target: every runner route is a 404")
        return
    if code == 503:
        if not isinstance(b, dict) or b.get("code") != "runners_unconfigured":
            raise Fail(f"GET /v1/runners/runs -> 503 without runners_unconfigured: {str(b)[:200]}")
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET /v1/runners/runs -> {code}: {str(b)[:200]}")
    now = datetime.datetime.now(datetime.timezone.utc)
    age = lambda iso: (now - datetime.datetime.fromisoformat(iso.replace("Z", "+00:00"))).total_seconds()
    queued = [r for r in b["rows"] if r.get("kind") == "job" and r.get("status") == "queued"]
    ghosts = [r["id"] for r in queued if age(r["created_at"]) > GHOST_LIMIT_S]
    ctx.metric("runner_jobs_queued", len(queued))
    ctx.metric("runner_jobs_queued_past_24h", len(ghosts))
    if ghosts:
        raise Fail(f"{len(ghosts)} runner job(s) still queued past GitHub's 24 h limit (the safety poll closes them): {ghosts[:5]}")
# ── test analytics, migration, status and operations ──────────────────────────

@check("runners.tests_api", "meta", kind="correctness", cost="light")
def runners_tests_api(ctx):
    """Test analytics reads (/v1/runners/tests/*) answer with their shapes for any org, with or
    without uploads; an upload without a runner VM's token is a 401 and stores nothing; the
    quarantine of a test the org does not have is refused. Read-only on every target."""
    code, b, _ = ctx.req("GET", "/v1/runners/tests/summary?days=7", retry_503=False)
    if _switched_off(code, b):
        ctx.note(f"{SWITCH} is off on this target: /v1/runners/tests is a 404 like every runner route")
        return
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/runners/tests/summary -> {code}: {str(b)[:200]}")
    for k in ("days", "threshold", "repos", "kpis", "flakiest", "failing", "slowest", "uploads"):
        if k not in b:
            raise Fail(f"tests summary lacks {k}: {sorted(b)}")
    if b["days"] != 7:
        raise Fail(f"tests summary days {b['days']!r}, asked for 7")
    for k in ("results", "failed", "tests", "flaky", "quarantined", "suggested"):
        if not isinstance(b["kpis"].get(k), (int, float)):
            raise Fail(f"tests kpis.{k} is not a number: {b['kpis']}")
    for row in b["flakiest"] + b["failing"] + b["slowest"]:
        if not isinstance(row.get("id"), int) or not isinstance(row.get("history"), list):
            raise Fail(f"a test row without a numeric id and a history: {str(row)[:200]}")
    ctx.metric("runner_tests_known", b["kpis"]["tests"])

    code, q, _ = ctx.req("GET", "/v1/runners/tests/quarantine")
    if code != 200 or not isinstance(q, dict) or not isinstance(q.get("tests"), list):
        raise Fail(f"GET /v1/runners/tests/quarantine -> {code}: {str(q)[:200]}")
    code, s, _ = ctx.req("GET", "/v1/runners/tests/settings")
    if code != 200 or not isinstance(s, dict) or not isinstance(s.get("collect"), bool) or not isinstance(s.get("flaky_threshold"), (int, float)):
        raise Fail(f"GET /v1/runners/tests/settings -> {code}: {str(s)[:200]}")
    ctx.metric("runner_tests_collection_on", s.get("collection_off_reason") is None)

    code, d, _ = ctx.req("GET", "/v1/runners/tests/cases/999999999999")
    if code != 404:
        raise Fail(f"GET /v1/runners/tests/cases/<unknown> -> {code}, wanted 404")
    code, d, _ = ctx.req("PUT", "/v1/runners/tests/cases/999999999999/quarantine", {"quarantined": True})
    if code not in (403, 404):
        raise Fail(f"PUT /v1/runners/tests/cases/<unknown>/quarantine -> {code}, wanted 403 or 404: {str(d)[:200]}")
    # No token, a forged one: refused before anything is read.
    for name, h in (("no token", {}), ("a forged token", {"Authorization": "Bearer ptt_forged"})):
        code, u, _ = ctx.req("POST", "/v1/runners/tests/upload?name=junit.xml", data=b"<testsuite/>",
                             headers={"Content-Type": "application/xml", **h}, retry_503=False)
        if code != 401:
            raise Fail(f"POST /v1/runners/tests/upload with {name} -> {code}, wanted 401: {str(u)[:200]}")


@check("runners.migrate", "meta", kind="correctness", cost="light")
def runners_migrate(ctx):
    """The paste converter rewrites runs-on lines to Platinum labels and says why the rest stay;
    the repository dry run refuses a repository the org does not have (404), or answers 503
    runners_unconfigured without the runner GitHub App. Nothing is written on GitHub."""
    yaml = "jobs:\n  t:\n    runs-on: ubuntu-latest # suite\n  m:\n    runs-on: macos-latest\n"
    code, b, _ = ctx.req("POST", "/v1/runners/migrate", {"yaml": yaml, "vcpu": 4}, retry_503=False)
    if _switched_off(code, b):
        ctx.note(f"{SWITCH} is off on this target")
        return
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"POST /v1/runners/migrate -> {code}: {str(b)[:200]}")
    if [(c.get("from"), c.get("to")) for c in b.get("changes", [])] != [("ubuntu-latest", "platinum-4vcpu-ubuntu-2404")]:
        raise Fail(f"the converter changed {b.get('changes')}")
    if "runs-on: platinum-4vcpu-ubuntu-2404 # suite" not in b.get("yaml", ""):
        raise Fail("the converter lost the comment or the line")
    if [s.get("value") for s in b.get("skipped", [])] != ["macos-latest"] or b.get("invalid") is not None:
        raise Fail(f"the converter's skips / invalid: {b.get('skipped')} {b.get('invalid')}")
    code, bad, _ = ctx.req("POST", "/v1/runners/migrate", {"yaml": "jobs: [unclosed"})
    if code != 200 or "valid YAML" not in str((bad or {}).get("invalid")):
        raise Fail(f"a broken paste -> {code}: {str(bad)[:200]}")

    code, p, _ = ctx.req("POST", "/v1/runners/migrate/plan", {"repo": f"giga-none/repo-{int(time.time())}", "vcpu": 2}, retry_503=False)
    if code == 503:
        if not isinstance(p, dict) or p.get("code") != "runners_unconfigured":
            raise Fail(f"POST /v1/runners/migrate/plan -> 503 without runners_unconfigured: {str(p)[:200]}")
        ctx.note("no runner GitHub App on this target: asserted the unconfigured contract")
        return
    if code != 404:
        raise Fail(f"POST /v1/runners/migrate/plan for a repository the org does not have -> {code}, wanted 404: {str(p)[:200]}")
    code, p, _ = ctx.req("POST", "/v1/runners/migrate/pr", {"repo": f"giga-none/repo-{int(time.time())}"}, retry_503=False)
    if code not in (403, 404):
        raise Fail(f"POST /v1/runners/migrate/pr for a repository the org does not have -> {code}, wanted 403 or 404: {str(p)[:200]}")


@check("runners.status_readyz", "meta", kind="correctness", cost="light")
def runners_status_readyz(ctx):
    """GET /v1/runners/status answers every component with a state and the incidents; the
    public GET /v1/runners/readyz answers 200 or 503 with states only, never error text."""
    code, b, _ = ctx.req("GET", "/v1/runners/status", retry_503=False)
    if _switched_off(code, b):
        ctx.note(f"{SWITCH} is off on this target")
        return
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/runners/status -> {code}: {str(b)[:200]}")
    keys = [c.get("key") for c in b.get("components", [])]
    if keys != ["api", "webhooks", "controller", "vms"]:
        raise Fail(f"runner status components {keys}")
    states = {"operational", "degraded", "outage"}
    if b.get("status") not in states or any(c.get("status") not in states for c in b["components"]):
        raise Fail(f"runner status states {b.get('status')} {[c.get('status') for c in b['components']]}")
    if not isinstance(b.get("incidents"), list):
        raise Fail("runner status has no incidents list")
    ctx.metric("runner_status", b["status"])

    code, r, _ = ctx.req("GET", "/v1/runners/readyz", retry_503=False)
    if code not in (200, 503) or not isinstance(r, dict) or not isinstance(r.get("checks"), dict):
        raise Fail(f"GET /v1/runners/readyz -> {code}: {str(r)[:200]}")
    if (code == 200) != (r.get("ok") is True):
        raise Fail(f"readyz said ok={r.get('ok')} with {code}")
    if re.search(r"error|postgres://|password", json.dumps(r), re.I):
        raise Fail(f"readyz leaks detail: {json.dumps(r)[:200]}")
    ctx.metric("runner_readyz_ok", r.get("ok"))


@check("admin.runners_ops", "admin", kind="correctness", cost="light")
def admin_runners_ops(ctx):
    """The operator's Runners operations (/internal/admin/runners/ops.json, incidents,
    maintenance): refused to an org key; with an admin token ops.json answers readiness and the
    measured components, the incident list answers, a malformed incident is a 400, an unknown
    incident a 404 and an unknown task a 400. Opens no incident and runs no task."""
    import gutil as g
    from checks_card_links import _req
    from core import Skip

    for method, path in (("GET", "/internal/admin/runners/ops.json"), ("GET", "/internal/admin/runners/incidents"),
                         ("POST", "/internal/admin/runners/maintenance/retention")):
        status, _, _ = _req(ctx, method, path, token=ctx.t.key)
        if status not in (401, 403):
            raise Fail(f"an org key on {method} {path} -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusals ran")
    status, ops, ms = _req(ctx, "GET", "/internal/admin/runners/ops.json", token=admin)
    if status != 200 or not isinstance(ops, dict):
        raise Fail(f"GET /internal/admin/runners/ops.json -> {status}: {str(ops)[:200]}")
    if [c.get("key") for c in ops.get("components", [])] != ["api", "webhooks", "controller", "vms"]:
        raise Fail(f"ops.json components {ops.get('components')}")
    if not isinstance((ops.get("readiness") or {}).get("checks"), dict):
        raise Fail(f"ops.json readiness {ops.get('readiness')}")
    ctx.metric("admin_runners_ops_ms", round(ms, 1))
    status, inc, _ = _req(ctx, "GET", "/internal/admin/runners/incidents", token=admin)
    if status != 200 or not isinstance((inc or {}).get("incidents"), list):
        raise Fail(f"GET /internal/admin/runners/incidents -> {status}: {str(inc)[:200]}")
    status, _, _ = _req(ctx, "GET", "/internal/admin/runners/incidents/999999999999", token=admin)
    if status != 404:
        raise Fail(f"GET an unknown incident -> {status}, wanted 404")
    status, bad, _ = _req(ctx, "POST", "/internal/admin/runners/incidents", {"body": "no title"}, token=admin)
    if status != 400:
        raise Fail(f"POST /internal/admin/runners/incidents without a title -> {status}, wanted 400: {str(bad)[:200]}")
    status, _, _ = _req(ctx, "PATCH", "/internal/admin/runners/incidents/999999999999", {"body": "x"}, token=admin)
    if status != 404:
        raise Fail(f"PATCH an unknown incident -> {status}, wanted 404")
    status, _, _ = _req(ctx, "POST", "/internal/admin/runners/maintenance/everything", token=admin)
    if status != 400:
        raise Fail(f"POST /internal/admin/runners/maintenance/<unknown> -> {status}, wanted 400")


ALLOWANCE_KEY = "runners.api_free_minutes"


@check("runners.api_allowance", "admin", kind="correctness", cost="light")
def runners_api_allowance(ctx):
    """API runner VMs' free monthly minutes (runners/allowance.ts): runners.api_free_minutes is a
    config key (default 3000, 0 = off), and the 'api-allowance' maintenance task, run by an operator,
    answers how many orgs it covered and what it granted, with no failures. Refused to an org key.
    Not on prod: a pass there writes real grant rows (the leader's timer does the same every 30 min)."""
    import gutil as g
    from checks_card_links import _req
    from core import Skip

    path = "/internal/admin/runners/maintenance/api-allowance"
    status, _, _ = _req(ctx, "POST", path, token=ctx.t.key)
    if status not in (401, 403):
        raise Fail(f"an org key on POST {path} -> {status}, wanted 401/403")
    if ctx.t.name == "prod" or ctx.t.api.rstrip("/") == "https://api.platinum.dev":
        raise Skip("runs the allowance pass, which writes grant rows: never on prod")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusal ran")

    status, cfg, _ = _req(ctx, "GET", "/internal/admin/config.json", token=admin)
    if status != 200 or not isinstance(cfg, dict):
        raise Fail(f"GET /internal/admin/config.json -> {status}: {str(cfg)[:200]}")
    row = next((r for r in cfg.get("config") or [] if isinstance(r, dict) and r.get("key") == ALLOWANCE_KEY), None)
    if row is None:
        raise Fail(f"{ALLOWANCE_KEY} is not a config key on this API")
    if row.get("default") != 3000 or not isinstance(row.get("value"), (int, float)) or row["value"] < 0:
        raise Fail(f"{ALLOWANCE_KEY}: default {row.get('default')!r}, value {row.get('value')!r}; want default 3000 and a value >= 0")
    ctx.metric("api_runner_free_minutes", row["value"])

    status, b, ms = _req(ctx, "POST", path, token=admin, timeout=120)
    if status != 200 or not isinstance(b, dict) or b.get("task") != "api-allowance":
        raise Fail(f"POST {path} -> {status}: {str(b)[:200]}")
    r = b.get("result")
    if isinstance(r, dict) and r.get("skipped") == "already running":
        raise Skip("the leader's own allowance pass was running")
    if not isinstance(r, dict) or not all(isinstance(r.get(k), int) and r[k] >= 0 for k in ("orgs", "granted_micros", "failed")):
        raise Fail(f"the allowance pass answered {str(r)[:200]}, want orgs, granted_micros and failed as counts")
    if r["failed"] != 0:
        raise Fail(f"the allowance pass failed for {r['failed']} of {r['orgs']} orgs")
    ctx.metric("api_allowance_pass_ms", round(ms, 1))
    ctx.metric("api_allowance_orgs", r["orgs"])
    ctx.metric("api_allowance_granted_micros", r["granted_micros"])


@check("admin.runners_cache_storage", "admin", kind="correctness", cost="light")
def admin_runners_cache_storage(ctx):
    """The operator's shared runner cache view (/internal/admin/runners/cache-storage*): refused to an
    org key; with an admin token the overview and an org with no cache answer with their shapes, and a
    retention that is not a whole number of days is a 400 that stores nothing. Read-only, prod included."""
    import gutil as g
    from checks_card_links import _req
    from core import Skip

    base = "/internal/admin/runners/cache-storage"
    for method, path, body in (("GET", f"{base}.json", None), ("PUT", f"{base}/org_giga_none/policy", {"retentionDays": 7}),
                               ("DELETE", f"{base}/org_giga_none/policy", None)):
        status, _, _ = _req(ctx, method, path, body, token=ctx.t.key)
        if status not in (401, 403):
            raise Fail(f"an org key on {method} {path} -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusals ran")

    status, ov, ms = _req(ctx, "GET", f"{base}.json", token=admin)
    if status != 200 or not isinstance(ov, dict) or not {"totals", "nodes", "orgs"} <= set(ov):
        raise Fail(f"GET cache-storage.json -> {status}: {str(ov)[:200]}")
    t = ov["totals"]
    if t.get("durableBytes", 0) > t.get("bytes", -1) or t.get("pendingBytes", 0) > t.get("bytes", -1):
        raise Fail(f"cache totals do not add up: {t}")
    if sum(o["bytes"] for o in ov["orgs"]) != t["bytes"]:
        raise Fail("the orgs' cache bytes do not add up to the total")
    ctx.metric("admin_runner_cache_ms", round(ms, 1))
    ctx.metric("runner_cache_bytes", t["bytes"])

    status, one, _ = _req(ctx, "GET", f"{base}.json?org=org_giga_none", token=admin)
    if status != 200 or not isinstance(one, dict) or one.get("orgId") != "org_giga_none" or one.get("repos") != [] \
            or one.get("policy") is not None or one.get("totals", {}).get("entries") != 0:
        raise Fail(f"an org with no cache -> {status}: {str(one)[:200]}")

    for body in ({"retentionDays": 1.5}, {"retentionDays": "7"}, {}):
        status, b, _ = _req(ctx, "PUT", f"{base}/org_giga_none/policy", body, token=admin)
        if status != 400:
            raise Fail(f"PUT policy {body} -> {status}, wanted 400: {str(b)[:200]}")
    status, one, _ = _req(ctx, "GET", f"{base}.json?org=org_giga_none", token=admin)
    if status != 200 or one.get("policy") is not None:
        raise Fail(f"a refused retention was stored: {str(one)[:200]}")


@check("admin.runners_images", "admin", kind="correctness", cost="light")
def admin_runners_images(ctx):
    """The runner image pipeline's operator view (/internal/admin/runners/images*): refused to an org
    key; with an admin token every buildable image names its pinned recipe template and boots either
    that or its promoted build, and the actions refuse a malformed request (400) or a build asked of
    a non-leader (409) without queueing anything. Read-only, prod included."""
    import gutil as g
    from checks_card_links import _req
    from core import Skip

    base = "/internal/admin/runners"
    for method, path, body in (("GET", f"{base}/images.json", None), ("POST", f"{base}/images/rebuild", {"images": []}),
                               ("POST", f"{base}/images/rollback", {"image": "2404"})):
        status, _, _ = _req(ctx, method, path, body, token=ctx.t.key)
        if status not in (401, 403):
            raise Fail(f"an org key on {method} {path} -> {status}, wanted 401/403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the org-key refusals ran")

    status, ov, ms = _req(ctx, "GET", f"{base}/images.json", token=admin)
    if status != 200 or not isinstance(ov, dict) or not isinstance(ov.get("images"), list) or not isinstance(ov.get("requests"), list):
        raise Fail(f"GET images.json -> {status}: {str(ov)[:200]}")
    names = [i.get("image") for i in ov["images"]]
    if "2404" not in names:
        raise Fail(f"images.json lacks the 2404 image: {names}")
    for i in ov["images"]:
        if not str(i.get("pinned") or "").startswith(f"platinum-runner-{i['image']}-"):
            raise Fail(f"image {i['image']}: pinned template {i.get('pinned')!r}")
        if i.get("boots") not in (None, i["pinned"], i.get("promoted")):
            raise Fail(f"image {i['image']} boots {i.get('boots')!r}: neither its pinned nor its promoted template")
        if not isinstance(i.get("versions"), list):
            raise Fail(f"image {i['image']}: versions {i.get('versions')!r}")
    pending = len(ov["requests"])
    ctx.metric("admin_runner_images_ms", round(ms, 1))
    ctx.metric("runner_images_promoted", sum(1 for i in ov["images"] if i.get("promoted")))

    for method, path, body, want in (
        ("POST", f"{base}/images/rebuild", {"images": ["no-such-image"]}, 400),
        ("POST", f"{base}/images/rebuild", {"force": "yes"}, 400),
        ("POST", f"{base}/images/promote", {"id": 0}, 400),
        ("POST", f"{base}/images/rollback", {"image": "no-such-image"}, 400),
        ("POST", f"{base}/maintenance/images", None, 409),
    ):
        status, b, _ = _req(ctx, method, path, body, token=admin)
        if status != want:
            raise Fail(f"{method} {path} {body} -> {status}, wanted {want}: {str(b)[:200]}")
    status, ov2, _ = _req(ctx, "GET", f"{base}/images.json", token=admin)
    if status != 200 or len(ov2.get("requests", [])) > pending:
        raise Fail("a refused request queued a rebuild")


@check("runners.job_log_tail", "meta", kind="correctness", cost="light")
def runners_job_log_tail(ctx):
    """A finished job's log says which part of it an answer holds, and ?tail=1 holds its last line. Where Runners is
    off (the load lane: 503 runners_unconfigured) the log route, ?tail included, answers the same refusal as every
    runner route: the new parameter is read behind the switch, never past it."""
    code, b, _ = ctx.req("GET", "/v1/runners/runs?view=jobs&range=7d&limit=50")
    if _switched_off(code, b) or (code == 503 and b.get("code") == "runners_unconfigured"):
        off = (code, b.get("code"))
        for q in ("?tail=1", "?tail=yes", ""):
            lcode, lb, _ = ctx.req("GET", f"/v1/runners/jobs/1/logs{q}")
            got = (lcode, lb.get("code") if isinstance(lb, dict) else None)
            if got != off:
                raise Fail(f"Runners is off ({off[0]} {off[1]}) but GET /v1/runners/jobs/1/logs{q} -> {got[0]} {got[1]}")
        ctx.metric("runner_log_route_off", 1)
        ctx.note(f"Runners is off on this target ({off[0]} {off[1]}): the job log route, ?tail included, answers the same")
        return
    if code != 200:
        raise Fail(f"GET /v1/runners/runs -> {code}: {str(b)[:200]}")
    code, r, _ = ctx.req("GET", "/v1/runners/jobs/1/logs?tail=yes")
    if (code, r.get("code")) != (400, "bad_request"):
        raise Fail(f"?tail=yes is not refused: {code} {r.get('code')}")
    for job in [r for r in b["rows"] if r["state"] in ("ok", "fail")][:10]:
        path = f"/v1/runners/jobs/{job['id']}/logs"
        code, head, _ = ctx.req("GET", path)
        if code in (404, 409, 410):
            continue   # GitHub has no log of this job any more, or its repository was unlinked
        tcode, tail, _ = ctx.req("GET", path + "?tail=1")
        if (code, tcode) != (200, 200):
            raise Fail(f"GET {path} -> {code}, with ?tail=1 {tcode}: {head.get('code')}, {tail.get('code')}")
        want = ("head", "tail") if head["truncated"] else ("all", "all")
        if (head.get("kept"), tail.get("kept")) != want or tail["truncated"] != head["truncated"]:
            raise Fail(f"job {job['id']}: kept is {head.get('kept')} and {tail.get('kept')}, want {want}")
        if not head["truncated"] and head["text"] != tail["text"]:
            raise Fail(f"job {job['id']}: a whole log differs with ?tail=1")
        ctx.metric("runner_log_kept", tail["kept"])
        ctx.metric("runner_log_bytes", tail["bytes"])   # never the log's own text
        return
    ctx.note("no finished job with a log in the last 7 days")
