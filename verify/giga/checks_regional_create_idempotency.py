"""Restricted native create canary; never activates it on a live target."""
import uuid

import gutil as g
from core import Fail, Skip, check
from checks_deep_account import call, mutating


@check("lifecycle.regional_create_idempotency", "lifecycle", kind="correctness", cost="light", serial=True)
def regional_create_idempotency(ctx):
    """One keyed plain native create replays the original 201; changed raw input is 422."""
    mutating(ctx)
    code, me, _ = ctx.req("GET", "/v1/me")
    if code != 200 or not isinstance(me, dict):
        raise Fail("cannot read target principal")
    # This check must not turn a grant on: rollout needs a fleet-wide writer
    # cutover/legacy-receipt barrier, not a local test process's config write.
    if not ctx.t.meta.get("regional_create_idempotency_enabled"):
        raise Skip("regional native canary not declared enabled after writer cutover")
    template = ctx.t.template
    if not template.startswith("tpl_"):
        raise Skip("regional native canary requires target.template to be an explicit ready template id")
    key = "giga-regional-" + uuid.uuid4().hex
    body = {"template": template, "name": "pdev-regional-" + uuid.uuid4().hex[:12],
            "cpu": 1, "ram_mb": 512, "disk_gb": ctx.t.shape[2]}
    made = set()
    try:
        # call deliberately avoids Ctx.req's metadata injection: this canary
        # accepts no metadata/preparation fields. Every returned id is adopted.
        ctx.reserve()
        code, first, _ = call(ctx, "POST", "/v1/sandboxes", body, headers={"Idempotency-Key": key}, retry=False)
        if isinstance(first, dict) and first.get("id"):
            made.add(first["id"])
            ctx.adopt(first["id"])
        if code != 201 or not isinstance(first, dict):
            raise Fail(f"regional initial create returned {code}")
        code, replay, _ = call(ctx, "POST", "/v1/sandboxes", body, headers={"Idempotency-Key": key}, retry=False)
        if isinstance(replay, dict) and replay.get("id"):
            made.add(replay["id"])
            ctx.adopt(replay["id"])
        if code != 201 or replay != first:
            raise Fail("regional retry did not return identical original 201/body")
        code, refused, _ = call(ctx, "POST", "/v1/sandboxes", {**body, "ignored_vendor_field": True},
                                headers={"Idempotency-Key": key}, retry=False)
        if isinstance(refused, dict) and refused.get("id"):
            made.add(refused["id"])
            ctx.adopt(refused["id"])
        if code != 422 or not isinstance(refused, dict) or refused.get("code") != "idempotency_key_reused":
            raise Fail(f"changed raw field returned {code}, expected 422")
        ctx.metrics["regional_distinct_returned_sandbox_ids"] = len(made)
    finally:
        for sid in made:
            code, _, _ = call(ctx, "DELETE", "/v1/sandboxes/" + g.q(sid), retry=False)
            if code != 200:
                raise Fail(f"synthetic sandbox cleanup returned {code}")
