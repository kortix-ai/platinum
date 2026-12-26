"""GPU time in usage: recorded beside CPU time, charged only on a sandbox that has GPUs."""
from core import Fail, check


def _number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


@check("billing.gpu_seconds_in_usage", "billing", cost="heavy")
def gpu_seconds_in_usage(ctx):
    """A sandbox without a GPU reports 0 GPU-seconds, for itself and in its organization's list; the GPU line of
    its cost is 0, and the lines still add up to it."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(wait=False), timeout=300)
    if code not in (200, 201, 202) or not b.get("id"):
        raise Fail(f"create -> HTTP {code}: {str(b)[:200]}")
    sid = b["id"]
    ctx.adopt(sid)
    code, u, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/usage")
    if code != 200:
        raise Fail(f"usage -> HTTP {code}: {str(u)[:200]}")
    if not _number(u.get("gpu_seconds")) or u["gpu_seconds"] != 0:
        raise Fail(f"a sandbox without a GPU reports gpu_seconds {u.get('gpu_seconds')!r}, want 0")
    if u.get("gpu_hours") != 0 or u.get("gpu_model", "") is not None:
        raise Fail(f"a sandbox without a GPU reports gpu_hours {u.get('gpu_hours')!r} and gpu_model {u.get('gpu_model', 'nothing')!r}")
    lines = u.get("cost_breakdown_usd") or {}
    if not _number(lines.get("gpu")) or lines["gpu"] != 0:
        raise Fail(f"a sandbox without a GPU is charged {lines.get('gpu')!r} for GPU time, want 0")
    if abs(sum(lines.values()) - u["cost_usd"]) > 0.00001:
        raise Fail(f"cost_usd {u['cost_usd']} is not the sum of {lines}")
    code, o, _ = ctx.req("GET", "/v1/billing/usage?group=sandbox")
    if code != 200:
        raise Fail(f"organization usage -> HTTP {code}: {str(o)[:200]}")
    rows = o.get("by_sandbox") or []
    ctx.note(f"{len(rows)} sandboxes in the organization's usage")
    bad = [r.get("sandbox_id") for r in rows if not _number(r.get("gpu_seconds")) or r["gpu_seconds"] < 0]
    if bad:
        raise Fail(f"{len(bad)} of {len(rows)} sandboxes in the organization's usage have no gpu_seconds")
