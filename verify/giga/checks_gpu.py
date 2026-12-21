"""GPU sandboxes: a create gets a whole GPU, or a typed refusal that leaves nothing behind.

Most targets have no GPU, or an organization without access; there the refusal is the contract.
verify/p1-wave11-gpu-sandbox-e2e.sh is the full proof for a GPU host."""
from core import Fail, check
import gutil as g

SEE = ("for d in /sys/bus/pci/devices/*; do grep -q ^0x03 $d/class && cat $d/vendor $d/device; done | tr '\\n' ' '")


@check("gpu.create_or_refuse", "lifecycle", cost="heavy")
def gpu_create_or_refuse(ctx):
    """Refused by name (403 gpu_not_enabled, 503 for gpu), or: a GPU in the guest, no memory snapshot, and
    a GPU again after stop and start."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(gpus=1), timeout=300)
    b = b if isinstance(b, dict) else {}
    if code == 403 and b.get("code") == "gpu_not_enabled":
        return ctx.note("no GPU access on this target: refused by name")
    if code == 503 and b.get("code") == "capacity" and b.get("resource") == "gpu":
        return ctx.note("GPU access but no free GPU: refused by name")
    if code not in (200, 201, 202) or not b.get("id"):
        raise Fail(f"create with gpus=1 -> HTTP {code}: {str(b)[:200]}")
    sid = b["id"]
    ctx.adopt(sid)
    ctx.wait_state(sid, {"running"}, timeout=300)
    seen = ctx.exec(sid, SEE)[0].strip()
    if len(seen.split()) != 2:
        raise Fail(f"one GPU asked for, the guest sees {seen!r}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {})
    if code != 409 or b.get("code") != "gpu_unsupported":
        raise Fail(f"snapshot with a GPU -> HTTP {code}: {str(b)[:200]}, want 409 gpu_unsupported")
    g.stop(ctx, sid)
    g.start(ctx, sid)
    again = ctx.exec(sid, SEE)[0].strip()
    if again != seen:
        raise Fail(f"after stop and start the guest sees {again!r}, before it {seen!r}")


@check("gpu.type_or_refuse", "lifecycle", cost="light")
def gpu_type_or_refuse(ctx):
    """gpu_type without gpus is a 400, and so is a model no host has, with the valid ones named (403 where the
    organization has no GPU access). Neither leaves a sandbox."""
    def refused(want, **gpu):
        code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(**gpu), retry_503=False)
        b = b if isinstance(b, dict) else {}
        if b.get("id"):
            ctx.adopt(b["id"])
        if (code, b.get("code")) not in want:
            raise Fail(f"create with {gpu} -> HTTP {code} {b.get('code')}: {str(b)[:200]}, want one of {sorted(want)}")
        return b
    refused({(400, "bad_request")}, gpu_type="h100")
    b = refused({(400, "gpu_type_unavailable"), (403, "gpu_not_enabled")}, gpus=1, gpu_type="ffff:fff0")
    if b["code"] == "gpu_type_unavailable" and not isinstance(b.get("valid_gpu_types"), list):
        raise Fail(f"the refusal names no valid types: {str(b)[:200]}")
