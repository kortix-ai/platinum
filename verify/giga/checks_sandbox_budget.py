"""Per-sandbox spend cap (docs/billing.md#cap-one-sandbox): a sandbox created with max_cost_usd is
stopped once its own metered usage reaches the cap, start answers 402 sandbox_budget_exhausted while
it is over, and raising the cap lets it start again. An uncapped sandbox beside it keeps running."""
from __future__ import annotations

from core import Fail, check, clock

CAP_USD = 0.0001  # about 10 s of a 1 vCPU sandbox: the first metered minute is past it


@check("billing.sandbox_max_cost", "billing", kind="correctness", cost="heavy")
def sandbox_max_cost(ctx):
    """Create a capped sandbox and an uncapped one. The capped one reaches stopped on its own within a
    few minutes (metering about once a minute, the reaper twice a minute); start then answers 402
    sandbox_budget_exhausted with spent_usd at or over max_cost_usd. PATCH max_cost_usd=10 lets it
    start and run. The uncapped sandbox is still running throughout. Times cap_to_stopped_ms."""
    t0 = clock()
    sid, _ = ctx.create(max_cost_usd=CAP_USD)  # create() answers (id, ms), not the body
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 200 or (b or {}).get("max_cost_usd") != CAP_USD:
        raise Fail(f"GET after create -> {code}, max_cost_usd={(b or {}).get('max_cost_usd')!r}, want {CAP_USD}")
    control, _ = ctx.create()

    ctx.wait_state(sid, {"stopped"}, timeout=480)
    ctx.time("cap_to_stopped_ms", (clock() - t0) * 1000)
    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{control}", timeout=30)
    if (s or {}).get("state") != "running":
        raise Fail(f"the uncapped sandbox is {(s or {}).get('state')!r}, not running")

    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=60)
    if code != 402 or (r or {}).get("code") != "sandbox_budget_exhausted":
        raise Fail(f"start past the cap -> {code}: {str(r)[:200]}")
    if not (isinstance(r.get("spent_usd"), (int, float)) and r["spent_usd"] >= CAP_USD and r.get("max_cost_usd") == CAP_USD):
        raise Fail(f"402 body does not show the cap and the spend: {str(r)[:200]}")

    code, p, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}", {"max_cost_usd": 10}, timeout=30)
    if code != 200 or (p or {}).get("max_cost_usd") != 10:
        raise Fail(f"PATCH max_cost_usd=10 -> {code}: {str(p)[:200]}")
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
    if code not in (200, 202):
        raise Fail(f"start under the raised cap -> {code}: {str(r)[:200]}")
    ctx.wait_state(sid, {"running"}, timeout=300)


@check("billing.sandbox_max_cost_tree", "billing", kind="correctness", cost="heavy")
def sandbox_max_cost_tree(ctx):
    """A capped parent and an uncapped child of it (parent_id): the child's spend counts against the
    parent's cap, so within a few minutes the reaper stops BOTH, start of the child answers 402
    sandbox_budget_exhausted naming the parent (budget_sandbox_id), and a new child under the parent
    is refused with the same 402. Raising the parent's cap lets the child start. Times
    tree_cap_to_stopped_ms."""
    t0 = clock()
    parent, _ = ctx.create(max_cost_usd=CAP_USD)
    kid, _ = ctx.create(parent_id=parent)
    ctx.wait_state(kid, {"stopped"}, timeout=480)
    ctx.wait_state(parent, {"stopped"}, timeout=120)
    ctx.time("tree_cap_to_stopped_ms", (clock() - t0) * 1000)

    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{kid}/start", {}, timeout=60)
    if code != 402 or (r or {}).get("code") != "sandbox_budget_exhausted" or r.get("budget_sandbox_id") != parent:
        raise Fail(f"start of the child past its parent's cap -> {code}: {str(r)[:200]}")
    ctx.reserve(1)
    code, r, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(None, None, None, False, parent_id=parent), timeout=60)
    if code != 402 or (r or {}).get("budget_sandbox_id") != parent:
        if isinstance(r, dict) and r.get("id"):
            ctx.adopt(r["id"])
        raise Fail(f"a new child under the exhausted parent -> {code}: {str(r)[:200]}")

    code, p, _ = ctx.req("PATCH", f"/v1/sandboxes/{parent}", {"max_cost_usd": 10}, timeout=30)
    if code != 200:
        raise Fail(f"PATCH the parent's cap to 10 -> {code}: {str(p)[:160]}")
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{kid}/start?wait_for_state=running", {}, timeout=240)
    if code not in (200, 202):
        raise Fail(f"start of the child under the raised cap -> {code}: {str(r)[:200]}")
    ctx.wait_state(kid, {"running"}, timeout=300)
