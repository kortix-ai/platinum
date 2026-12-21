"""GPU access: a sandbox with a GPU, asked for by an organization that has none, is refused by name.

Most targets have no GPU host, and there the refusal is the contract. A target whose organization has access answers
from its capacity instead, and there the check is the sandbox's first rule: it stops without memory."""
from core import Fail, check


@check("gpu.access_refused_by_name", "lifecycle", cost="heavy")
def gpu_access_refused_by_name(ctx):
    """403 gpu_not_enabled that says how many GPUs were asked for and names no operator route, 503 for a GPU, or a
    sandbox whose stop with memory is a 409 gpu_unsupported."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(gpus=1), timeout=300, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if code == 403 and b.get("code") == "gpu_not_enabled":
        if b.get("requested_gpus") != 1:
            raise Fail(f"asked for 1 GPU, the refusal says {b.get('requested_gpus')!r}: {str(b)[:200]}")
        if "/internal/" in str(b.get("error")):
            raise Fail(f"the refusal sends a customer to an operator route: {str(b)[:200]}")
        return ctx.note("no GPU access on this target: refused by name")
    if code == 503 and b.get("code") == "capacity" and b.get("resource") == "gpu":
        return ctx.note("GPU access but no free GPU: refused by name")
    if code not in (200, 201, 202) or not b.get("id"):
        raise Fail(f"create with gpus=1 -> HTTP {code}: {str(b)[:200]}")
    sid = b["id"]
    ctx.adopt(sid)
    ctx.wait_state(sid, {"running"}, timeout=300)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {"memory": "keep"})
    if code != 409 or not isinstance(b, dict) or b.get("code") != "gpu_unsupported":
        raise Fail(f"a stop that keeps the memory of a GPU sandbox -> HTTP {code}: {str(b)[:200]}, want 409 gpu_unsupported")
