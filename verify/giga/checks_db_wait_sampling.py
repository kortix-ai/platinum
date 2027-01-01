"""Read-local wait diagnostics: never activates collection or creates database waits."""
from checks_meta import _admin_key, _http, _json
from core import Fail, Skip, check

PATH = "/internal/admin/metrics.json?dbWait=1"


@check("admin.db_wait_sampling", "admin", kind="correctness", cost="light")
def db_wait_sampling(ctx):
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("target provides no operator credential")
    code, _, _ = _http(ctx, "GET", PATH, key=False)
    if code not in (401, 403):
        raise Fail(f"anonymous wait diagnostic read returned {code}")
    code, headers, raw = _http(ctx, "GET", PATH, key=admin)
    if code == 404:
        ctx.note("collection disabled; operator read refused without enabling it")
        return
    body = _json(raw)
    if code != 200 or set(body or {}) != {"dbWait"} or "no-store" not in headers.get("cache-control", ""):
        raise Fail("invalid wait diagnostic response or cache policy")
    h = body["dbWait"]
    if set(h) != {"scope", "intervalMs", "maxSamples", "maxBytes", "bytes", "evicted", "skippedBusy", "samples"}:
        raise Fail("unexpected diagnostic history fields")
    if (h["scope"], h["intervalMs"], h["maxSamples"], h["maxBytes"]) != ("this_process", 2000, 1800, 4194304):
        raise Fail("diagnostic scope or bounds changed")
    if len(h["samples"]) > 1800 or not 0 <= h["bytes"] <= 4194304:
        raise Fail("diagnostic history bound exceeded")
    for sample in h["samples"]:
        if set(sample) != {"at", "elapsedMs", "outcome", "blocked", "blockers", "hidden", "groups"}:
            raise Fail("unexpected sample fields")
        if sample["outcome"] not in ("ok", "error", "busy") or len(sample["groups"]) > 400:
            raise Fail("invalid sample outcome or group cap")
        for group in sample["groups"]:
            if set(group) != {"pool", "state", "wait", "count", "maxAgeMs"}:
                raise Fail("unexpected wait group fields")
            if group["pool"] not in ("request", "control", "status", "background", "other"):
                raise Fail("unrecognized pool label")
            if group["state"] not in ("active", "idle", "idle in transaction", "idle in transaction (aborted)", "disabled", "hidden", "other"):
                raise Fail("unrecognized state")
            if group["wait"] not in ("none", "lock", "lwlock", "io", "ipc", "timeout", "client", "activity", "bufferpin", "extension", "other"):
                raise Fail("unrecognized wait class")
    ctx.metric("db_wait_samples", len(h["samples"]))
    ctx.note("query-free bounded process-local history and anonymous refusal verified")
