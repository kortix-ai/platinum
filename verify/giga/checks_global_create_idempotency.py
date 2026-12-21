"""Shared GLOBAL secret/webhook create keys on a synthetic, non-production target."""
import uuid

import gutil as g
from core import Fail, Skip, check, request_pause
from checks_deep_account import call, expect, hide, mutating


@check("account.global_create_idempotency", "account", kind="correctness", cost="light", serial=True)
def global_create_idempotency(ctx):
    """One org/key creates 1 secret; retries replay metadata and cross-operation reuse is 422."""
    mutating(ctx)
    admin = g.admin_token(ctx)
    headers = {"Authorization": f"Bearer {admin}"}
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail("GET /v1/me named no org")
    path = f"/internal/admin/org-overrides/{g.q(org)}"
    code, grant, _ = ctx.req("PATCH", path, {"set": {"globalCreateIdempotency": True}}, headers=headers)
    if code == 400:
        raise Skip("this build does not register globalCreateIdempotency")
    if code != 200 or not isinstance(grant, dict) or not grant.get("ok"):
        raise Fail(f"global create canary grant returned {code}")
    old = (grant.get("old") or {}).get("globalCreateIdempotency")
    restore = {"set": {"globalCreateIdempotency": old}} if isinstance(old, bool) else {"unset": ["globalCreateIdempotency"]}
    made_secrets, made_hooks = set(), set()
    suffix = uuid.uuid4().hex
    body = {"name": f"giga-tmp-{suffix}", "value": hide(f"synthetic-{suffix}"),
            "allow": ["api.example.com"], "headers": ["authorization"]}

    def create(surface, key, payload):
        code, result, _ = call(ctx, "POST", f"/v1/{surface}", payload, headers={"Idempotency-Key": key})
        if code == 201 and isinstance(result, dict) and result.get("id"):
            (made_secrets if surface == "secrets" else made_hooks).add(result["id"])
            hide(result.get("secret_returned_once"))
        return code, result

    try:
        # The admin write refreshes its own process only; cached grants on other
        # serving processes refresh every 20 seconds.
        request_pause(ctx, 25)
        key = f"giga-global-{suffix}"
        code, first = create("secrets", key, body)
        if code == 503 and isinstance(first, dict) and first.get("code") == "secrets_unavailable":
            raise Skip("this target has no org-secret keyring")
        expect(code, {}, 201, "keyed secret create")
        code, replay = create("secrets", key, dict(reversed(list(body.items()))))
        expect(code, {}, 201, "keyed secret retry")
        if first != replay or len(made_secrets) != 1 or "value" in replay:
            raise Fail("secret retry did not return only its original metadata")
        for surface, payload in [("secrets", {**body, "ignored": True}),
                                 ("secrets", {**body, "value": "different-synthetic-value"}),
                                 ("webhooks", {"url": "https://example.com/giga-tmp-hook"})]:
            code, refused = create(surface, key, payload)
            if code != 422 or not isinstance(refused, dict) or refused.get("code") != "idempotency_key_reused":
                raise Fail(f"changed raw body or operation returned {code}, expected 422")
        hook_key = f"giga-hook-global-{suffix}"
        hook_body = {"url": "https://example.com/giga-tmp-hook", "events": ["sandbox.created"]}
        code, first_hook = create("webhooks", hook_key, hook_body)
        expect(code, {}, 201, "keyed webhook create")
        code, replay_hook = create("webhooks", hook_key, hook_body)
        expect(code, {}, 201, "keyed webhook retry")
        if replay_hook != first_hook or len(made_hooks) != 1:
            raise Fail("webhook retry did not return its original result")
        code, refused = create("secrets", hook_key, {**body, "name": f"giga-tmp-other-{suffix}"})
        if code != 422 or not isinstance(refused, dict) or refused.get("code") != "idempotency_key_reused":
            raise Fail(f"webhook key reused for secret returned {code}, expected 422")
        ctx.metrics["global_secrets_per_replayed_key"] = len(made_secrets)
        ctx.metrics["global_webhooks_per_replayed_key"] = len(made_hooks)
    finally:
        try:
            failures = []
            for surface, ids in [("secrets", made_secrets), ("webhooks", made_hooks)]:
                for rid in ids:
                    code, _, _ = call(ctx, "DELETE", f"/v1/{surface}/{g.q(rid)}", record=False)
                    if code != 200:
                        failures.append((surface, code))
            if failures:
                raise Fail(f"synthetic global create cleanup returned {failures}")
        finally:
            code, restored, _ = ctx.req("PATCH", path, restore, headers=headers)
            if code != 200 or not isinstance(restored, dict) or not restored.get("ok"):
                raise Fail(f"global create canary grant restore returned {code}")
