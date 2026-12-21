"""Webhook create retries on a synthetic, non-production target; restore the org grant."""
import uuid

import gutil as g
from core import Fail, Skip, check, request_pause
from checks_deep_account import call, expect, hide, mutating


@check("webhooks.create_idempotency", "webhooks", kind="correctness", cost="light", serial=True)
def create_idempotency(ctx):
    """One org/key creates 1 webhook; replay returns the same 201/secret; changed body returns 422."""
    mutating(ctx)
    admin = g.admin_token(ctx)
    headers = {"Authorization": f"Bearer {admin}"}
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail("GET /v1/me named no org")
    path = f"/internal/admin/org-overrides/{g.q(org)}"
    code, grant, _ = ctx.req("PATCH", path, {"set": {"webhookCreateIdempotency": True}}, headers=headers)
    if code == 400:
        raise Skip("this build does not register webhookCreateIdempotency")
    if code != 200 or not isinstance(grant, dict) or not grant.get("ok"):
        raise Fail(f"webhook canary grant returned {code}")
    old = (grant.get("old") or {}).get("webhookCreateIdempotency")
    restore = {"set": {"webhookCreateIdempotency": old}} if isinstance(old, bool) else {"unset": ["webhookCreateIdempotency"]}
    made = set()
    try:
        # The admin write refreshes its own process only. Other control planes
        # refresh config every 20 s; requests after the grant may hit any one.
        request_pause(ctx, 25)
        key = f"giga-webhook-{uuid.uuid4().hex}"
        h = {"Idempotency-Key": key}
        body = {"url": f"https://example.com/giga-tmp-{ctx.run_id}", "events": ["sandbox.created"]}
        results = []
        for _ in range(2):
            code, response, _ = call(ctx, "POST", "/v1/webhooks", body, headers=h)
            if isinstance(response, dict):
                hide(response.get("secret_returned_once"))
                if response.get("id"):
                    made.add(response["id"])
            expect(code, {}, 201, "keyed webhook create")
            results.append(response)
        if results[0] != results[1] or len(made) != 1:
            raise Fail("webhook retry did not return the original response")
        if not isinstance(results[0].get("secret_returned_once"), str):
            raise Fail("webhook response omitted its signing secret")
        code, changed, _ = call(ctx, "POST", "/v1/webhooks", {**body, "events": ["sandbox.deleted"]}, headers=h)
        if code != 422 or not isinstance(changed, dict) or changed.get("code") != "idempotency_key_reused":
            if code == 201 and isinstance(changed, dict) and changed.get("id"):
                made.add(changed["id"])
                hide(changed.get("secret_returned_once"))
            raise Fail(f"changed webhook body returned {code}, expected 422")
        ctx.metrics["webhooks_created_per_replayed_key"] = len(made)
    finally:
        try:
            failed = []
            for wid in made:
                code, _, _ = call(ctx, "DELETE", f"/v1/webhooks/{g.q(wid)}", record=False)
                if code != 200:
                    failed.append(code)
            if failed:
                raise Fail(f"synthetic webhook cleanup returned {failed}")
        finally:
            code, restored, _ = ctx.req("PATCH", path, restore, headers=headers)
            if code != 200 or not isinstance(restored, dict) or not restored.get("ok"):
                raise Fail(f"webhook canary grant restore returned {code}")
