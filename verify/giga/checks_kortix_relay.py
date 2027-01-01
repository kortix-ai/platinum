"""Opt-in Kortix provider identity: live binding rotates at stop/start."""
from core import Fail, Skip, check


@check("kortix_relay.lifecycle_binding", "network", kind="correctness", cost="light")
def lifecycle_binding(ctx):
    sid, _ = ctx.create()
    path = f"/v1/sandboxes/{sid}/kortix-relay"
    code, before, _ = ctx.req("GET", path + "/binding", retry_503=False)
    if code == 503:
        raise Skip("Kortix relay needs the opted-in org, CP integration config and host capability")
    if code != 200 or not isinstance(before, dict) or before.get("sandbox_id") != sid:
        raise Fail(f"binding status {code}, expected exact sandbox tuple")
    identity = {k: before[k] for k in ("v", "agent_instance_id", "generation")}
    code, _, _ = ctx.req("POST", path + "/verify", identity, retry_503=False)
    if code != 200:
        raise Fail(f"exact live verify status {code}")
    code, _, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=180)
    if code not in (200, 202):
        raise Fail(f"stop status {code}")
    ctx.wait_state(sid, {"stopped"}, timeout=180)
    code, _, _ = ctx.req("POST", path + "/verify", identity, retry_503=False)
    if code != 409:
        raise Fail(f"stopped identity status {code}, expected409")
    code, _, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
    if code not in (200, 202):
        raise Fail(f"start status {code}")
    ctx.wait_state(sid, {"running"}, timeout=180)
    code, after, _ = ctx.req("GET", path + "/binding", retry_503=False)
    if code != 200 or not isinstance(after, dict):
        raise Fail(f"resumed binding status {code}")
    if (after.get("agent_instance_id"), after.get("generation")) == (before.get("agent_instance_id"), before.get("generation")):
        raise Fail("stop/start reused provider relay authority")
    code, _, _ = ctx.req("POST", path + "/verify", identity, retry_503=False)
    if code != 409:
        raise Fail(f"old generation after resume status {code}, expected409")
