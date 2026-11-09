"""Resume must preserve working egress and the user's deny policy."""
from core import Fail, check, clock
import gutil as g
from checks_deep_network import V4_A, V4_B, _until_reach, _net_get, _strip32


def cycle(ctx, sid, probes, expected, label):
    g.stop(ctx, sid)
    t0 = clock()
    g.start(ctx, sid)
    ctx.exec(sid, "true")
    ctx.time(label + "_resume_to_exec", (clock() - t0) * 1000)
    _until_reach(ctx, sid, probes, expected, 30, label)


@check("network.resume_open_and_policy_egress", "network", cost="heavy")
def resume_egress(ctx):
    """Two resumes cover both absent filter chains and a persisted real policy."""
    sid, _ = ctx.create()
    probes = [["tls", V4_A, 443], ["tls", V4_B, 443]]
    _until_reach(ctx, sid, probes, [True, True], 30, "initial open egress")
    cycle(ctx, sid, probes, [True, True], "open")
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/network", {"deny_out": [V4_B]})
    if code != 200 or not isinstance(body, dict) or body.get("ok") is not True:
        raise Fail(f"set deny policy -> {code}: {str(body)[:160]}")
    _until_reach(ctx, sid, probes, [True, False], 30, "policy installed")
    cycle(ctx, sid, probes, [True, False], "policy")
    if _strip32(_net_get(ctx, sid).get("deny_out")) != [V4_B]:
        raise Fail("deny policy changed across resume")
