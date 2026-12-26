"""What GPUs cost: GET /v1/gpu/capacity by model, and the GPU part of a sandbox's usage."""
from core import Fail, check


def _count(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


@check("billing.gpu_capacity_prices", "billing", cost="light")
def gpu_capacity_prices(ctx):
    """GET /v1/gpu/capacity lists each GPU model once per price, with counts that fit the totals and a price per
    GPU-hour that is a positive number, or null while GPU time is not charged; no field tells how many hosts there are."""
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
        if set(m) != {"type", "total", "allocated", "free", "price_usd_hour"} or not m["type"]:
            raise Fail(f"a model is {m!r}")
        if not all(_count(m[k]) for k in ("total", "allocated", "free")) or m["free"] > m["total"]:
            raise Fail(f"the counts of {m!r} do not fit")
        price = m["price_usd_hour"]
        if price is not None and not (isinstance(price, (int, float)) and not isinstance(price, bool) and price > 0):
            raise Fail(f"{m['type']} costs {price!r}, want a positive number or null")
    if len({(m["type"], m["price_usd_hour"]) for m in models}) != len(models):
        raise Fail(f"a model is listed twice at one price: {models}")
    # Fewer when a host has GPUs of several models: no gpu_type is placed there, so it is in no line.
    if sum(m["total"] for m in models) > b["gpuTotal"]:
        raise Fail(f"the models add up to more than gpuTotal {b['gpuTotal']}: {models}")
    ctx.note(f"{b['gpuTotal']} GPUs, {len(models)} models")
