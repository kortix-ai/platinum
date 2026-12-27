"""The organization's GPU limit (maxTotalGpus): shown beside its other pools, always a number, and held to."""
from core import Fail, check


def _quota(ctx):
    code, b, _ = ctx.req("GET", "/v1/auth/orgs/quota")
    gpus = ((b.get("pool") if isinstance(b, dict) else None) or {}).get("gpus") if code == 200 else None
    if not isinstance(gpus, dict):
        raise Fail(f"quota -> HTTP {code}, pool.gpus is {gpus!r}")
    used, cap = gpus.get("used"), gpus.get("cap")
    if type(used) is not int or used < 0 or type(cap) is not int or cap < 1:
        raise Fail(f"pool.gpus is {gpus}, want used >= 0 and cap >= 1")
    return gpus


@check("gpu.org_limit_shown", "lifecycle", cost="light")
def gpu_org_limit_shown(ctx):
    """GET /v1/auth/orgs/quota names the organization's GPUs in use and its limit, which is never empty and never 0."""
    ctx.metric("org_gpu_cap", _quota(ctx)["cap"])


@check("gpu.org_limit_enforced", "lifecycle")
def gpu_org_limit_enforced(ctx):
    """A create for one GPU more than the organization's limit leaves is 429 pool_exceeded for gpus and makes nothing.
    Needs no GPU: the limit is judged before the hosts are. Without GPU access, that refusal by name is the contract."""
    gpus = _quota(ctx)
    ask = gpus["cap"] - gpus["used"] + 1
    if ask > 8:
        return ctx.note(f"{gpus['cap'] - gpus['used']} GPUs left: no single create can pass the limit")
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(gpus=ask, wait=False), retry_503=False, retry_429=False)
    b = b if isinstance(b, dict) else {}
    if b.get("id"):
        ctx.adopt(b["id"])
    ctx.metric("gpu_limit_refusal_seen", 0)
    if code == 403 and b.get("code") == "gpu_not_enabled":
        return ctx.note("no GPU access on this target: only the refusal by name is proven")
    if code != 429 or b.get("code") != "pool_exceeded" or b.get("resource") != "gpus" or b.get("adding") != ask:
        raise Fail(f"{ask} GPUs with {gpus} -> HTTP {code}: {str(b)[:200]}, want 429 pool_exceeded for gpus")
    ctx.metric("gpu_limit_refusal_seen", 1)
