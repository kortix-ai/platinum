"""What GPUs cost: GET /v1/gpu/capacity by model, and the GPU part of a sandbox's usage."""
from core import Fail, check


def _count(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


@check("billing.gpu_capacity_prices", "billing", cost="light")
def gpu_capacity_prices(ctx):
    """GET /v1/gpu/capacity lists each GPU type once, with counts that fit the totals and what it costs per GPU-hour:
    a lowest and a highest price, 0 while GPU time is not charged, and one price when the two are the same, else null.
    No field tells how many hosts there are."""
    code, b, _ = ctx.req("GET", "/v1/gpu/capacity")
    if code != 200:
        raise Fail(f"gpu capacity -> HTTP {code}: {str(b)[:200]}")
    want = {"gpuTotal", "gpuAllocated", "gpuFree", "models"}
    if set(b) != want:
        raise Fail(f"fields {sorted(b)}, want {sorted(want)}")
    models = b["models"]
    if not isinstance(models, list):
        raise Fail(f"models is {models!r}, want a list")
    for m in models:
        if set(m) != {"type", "total", "allocated", "free", "price_usd_hour", "price_usd_hour_min", "price_usd_hour_max"} or not m["type"]:
            raise Fail(f"a model is {m!r}")
        if not all(_count(m[k]) for k in ("total", "allocated", "free")) or m["free"] > m["total"]:
            raise Fail(f"the counts of {m!r} do not fit")
        lo, hi = m["price_usd_hour_min"], m["price_usd_hour_max"]
        if not all(isinstance(p, (int, float)) and not isinstance(p, bool) for p in (lo, hi)) or not 0 <= lo <= hi:
            raise Fail(f"{m['type']} costs {lo!r} to {hi!r}")
        if m["price_usd_hour"] != (lo if lo == hi else None):
            raise Fail(f"{m['type']} has price_usd_hour {m['price_usd_hour']!r} for {lo} to {hi}")
    if len({m["type"] for m in models}) != len(models):
        raise Fail(f"a type is listed twice: {models}")
    # Fewer when a host has GPUs of several models: no gpu_type is placed there, so it is in no line.
    if sum(m["total"] for m in models) > b["gpuTotal"]:
        raise Fail(f"the models add up to more than gpuTotal {b['gpuTotal']}: {models}")
    if sum(m["free"] for m in models) > b["gpuFree"]:
        raise Fail(f"the models have more free than gpuFree {b['gpuFree']}: {models}")
    ctx.note(f"{b['gpuTotal']} GPUs, {len(models)} models")
