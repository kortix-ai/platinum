"""GPU sandboxes: a create gets a whole GPU, or a typed refusal that leaves nothing behind.

Most targets have no GPU, or an organization without access; there the refusal by name is the contract, and the check says
so in a note and in the metric gpu_seen. On a GPU host the guest must see exactly the one GPU it asked for, a memory snapshot
is refused, and the GPU is there again after a stop and a start (hosts/host-agent/cmd/host-agent/gpu.go).
verify/p1-wave11-gpu-sandbox-e2e.sh is the full proof for a GPU host.
"""
import gutil as g
from core import Fail, check

SEE = ("for d in /sys/bus/pci/devices/*; do grep -q ^0x03 $d/class && cat $d/vendor $d/device; done | tr '\\n' ' '")


@check("gpu.create_or_refuse", "lifecycle", cost="heavy")
def gpu_create_or_refuse(ctx):
    """Refused by name (403 gpu_not_enabled, or 503 for gpu), or one GPU in the guest, no memory snapshot, and one again after stop and start."""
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
