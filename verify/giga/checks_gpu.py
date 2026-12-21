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
