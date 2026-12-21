"""GPU sandboxes: a create gets a whole GPU, or a typed refusal that leaves nothing behind.

Most targets have no GPU, or an organization without access; there the refusal by name is the contract, and the check says
so in a note and in the metric gpu_seen. On a GPU host the guest must see exactly the one GPU it asked for, a memory snapshot
is refused, and the GPU is there again after a stop and a start (hosts/host-agent/cmd/host-agent/gpu.go).
verify/p1-wave11-gpu-sandbox-e2e.sh is the full proof for a GPU host.
"""
import secrets

import gutil as g
from core import Fail, check

SEE = ("for d in /sys/bus/pci/devices/*; do grep -q ^0x03 $d/class && cat $d/vendor $d/device; done | tr '\\n' ' '")


@check("gpu.create_or_refuse", "lifecycle", cost="heavy")
def gpu_create_or_refuse(ctx):
    """Refused by name (403 gpu_not_enabled, or 503 for gpu), or one GPU in the guest, no memory snapshot, and one again
    after stop and start."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(gpus=1), timeout=300, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if b.get("id"):
        ctx.adopt(b["id"])
    ctx.metric("gpu_seen", 0)
    if code == 403 and b.get("code") == "gpu_not_enabled":
        return ctx.note("no GPU access on this target: only the refusal by name is proven")
    if code == 503 and b.get("code") == "capacity" and b.get("resource") == "gpu":
        return ctx.note("no free GPU on this target: only the refusal by name is proven")
    if code not in (200, 201, 202) or not b.get("id"):
        raise Fail(f"create with gpus=1 -> HTTP {code}: {str(b)[:200]}")
    sid = b["id"]
    if ctx.wait_state(sid, {"running", "failed-start"}, timeout=300) != "running":
        _, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        raise Fail(f"a sandbox with a GPU did not start: {str((b or {}).get('errorMessage') or b)[:200]}")
    seen = ctx.exec(sid, SEE)[0].strip()
    if len(seen.split()) != 2:
        raise Fail(f"one GPU asked for, the guest sees {seen!r}")
    ctx.metric("gpu_seen", 1)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {})
    if code != 409 or not isinstance(b, dict) or b.get("code") != "gpu_unsupported":
        raise Fail(f"snapshot with a GPU -> HTTP {code}: {str(b)[:200]}, want 409 gpu_unsupported")
    g.stop(ctx, sid)
    g.start(ctx, sid)
    again = ctx.exec(sid, SEE)[0].strip()
    if again != seen:
        raise Fail(f"after stop and start the guest sees {again!r}, before it {seen!r}")
    ctx.metric("gpu_seen_after_stop_start", 1)


@check("gpu.size_ceilings", "lifecycle")
def gpu_size_ceilings(ctx):
    """64 vCPU and 256 GB are sizes a sandbox may ask for with a GPU only. Without one, a size past 16 vCPU, 32 GB or
    100 GB is refused by name, before the image it brings is built. Needs no GPU: access and room may refuse the rest."""
    # A default no other image spec has, to find a template built for these requests.
    mark = 2000 + secrets.randbelow(20000)
    image = {"base_image": "python:3.12-slim", "default_ram_mb": mark}
    for field, asked, cap in (("cpu", 17, 16), ("ram_mb", 32769, 32768), ("disk_gb", 101, 100)):
        body = {k: v for k, v in ctx.create_body(wait=False).items() if k not in ("template", "cpu", "ram_mb", "disk_gb")}
        code, b = _ask(ctx, {**body, "image": image, field: asked})
        if code != 400 or (b.get("code"), b.get("field"), b.get("cap")) != ("spec_over_tier_cap", field, cap):
            raise Fail(f"{field}={asked} without a GPU -> HTTP {code}: {str(b)[:200]}, want 400 spec_over_tier_cap at {cap}")
    code, rows, _ = ctx.req("GET", "/v1/templates")
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"template list -> HTTP {code}: {str(rows)[:200]}")
    built = [t["id"] for t in rows if mark in (t.get("default_ram_mb"), t.get("defaultRamMb"))]
    if built:
        raise Fail(f"a refused size had its image built first: {built}")

    code, b = _ask(ctx, ctx.create_body(shape=(65, 262144, 10), wait=False, gpus=1))
    if code != 400:
        raise Fail(f"cpu=65 with a GPU -> HTTP {code}: {str(b)[:200]}, want 400")
    code, b = _ask(ctx, ctx.create_body(shape=(64, 262144, 10), wait=False, gpus=1))
    # Past the size check: made, or refused for the plan, access, pool or room. A size nobody may have is 400 bad_request.
    if code not in (200, 201, 202) and (code, b.get("code")) not in (
            (400, "spec_over_tier_cap"), (403, "gpu_not_enabled"), (429, "pool_exceeded"), (503, "capacity")):
        raise Fail(f"64 vCPU and 256 GB with a GPU -> HTTP {code}: {str(b)[:200]}")
    ctx.note(f"64 vCPU and 256 GB with a GPU: HTTP {code} {b.get('code') or 'created'}")


@check("gpu.type_or_refuse", "lifecycle", cost="light")
def gpu_type_or_refuse(ctx):
    """gpu_type without gpus is a 400, and so is a model no host has, with the valid ones named (403 where the
    organization has no GPU access)."""
    def refused(want, **gpu):
        code, b = _ask(ctx, ctx.create_body(wait=False, **gpu))
        if (code, b.get("code")) not in want:
            raise Fail(f"create with {gpu} -> HTTP {code} {b.get('code')}: {str(b)[:200]}, want one of {sorted(want)}")
        return b
    refused({(400, "bad_request")}, gpu_type="h100")
    b = refused({(400, "gpu_type_unavailable"), (403, "gpu_not_enabled")}, gpus=1, gpu_type="ffff:fff0")
    if b["code"] == "gpu_type_unavailable" and not isinstance(b.get("valid_gpu_types"), list):
        raise Fail(f"the refusal names no valid types: {str(b)[:200]}")


def _ask(ctx, body):
    """One create; a sandbox it makes is cleaned up. A 503 is an answer, not a reason to ask again."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=300, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if code in (200, 201, 202) and b.get("id"):
        ctx.adopt(b["id"])
    return code, b
