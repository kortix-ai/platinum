"""The organization's GPU limit (maxTotalGpus): shown beside its other pools, always a number."""
from core import Fail, check


@check("gpu.org_limit_shown", "lifecycle", cost="light")
def gpu_org_limit_shown(ctx):
    """GET /v1/auth/orgs/quota names the organization's GPUs in use and its limit, which is never empty and never 0."""
    code, b, _ = ctx.req("GET", "/v1/auth/orgs/quota")
    gpus = ((b.get("pool") if isinstance(b, dict) else None) or {}).get("gpus") if code == 200 else None
    if not isinstance(gpus, dict):
        raise Fail(f"quota -> HTTP {code}, pool.gpus is {gpus!r}")
    used, cap = gpus.get("used"), gpus.get("cap")
    if type(used) is not int or used < 0 or type(cap) is not int or cap < 1:
        raise Fail(f"pool.gpus is {gpus}, want used >= 0 and cap >= 1")
    ctx.metric("org_gpu_cap", cap)
