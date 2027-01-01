"""The DPA's 90-day erasure of archived orgs (apps/api/src/orgErasure.ts), as an operator reads it:
GET /internal/admin/org-erasure/:orgId. The check reads the plan for the CALLER'S OWN org, which
is live: the switch must read one of off | dry_run | on, the org must not be due (reason
not_archived, no deadline, no erasure record), and the inventory must count the org's data the
erasure would take, at least the API key this check is using. A live org being reported due, or
its own key missing from the inventory, would mean the erasure could pick the wrong org or miss
data. Anonymous and malformed reads are refused. Read-only: nothing is created or changed. Safe on
prod.
"""
from __future__ import annotations

from checks_meta import _admin_key, _http, _json
from core import Fail, Skip, check

PLAN = "/internal/admin/org-erasure/{org}"
INVENTORY_KINDS = ("sandboxes", "volumes", "api_keys", "webhooks", "org_secrets", "browser_profiles",
                   "members", "templates", "legacy_volumes")


@check("org_erasure.live_org_never_due", "admin", kind="correctness", cost="light")
def org_erasure_live_org_never_due(ctx):
    """The erasure plan of the caller's live org: not due (not_archived), no record, and an inventory
    that counts at least the API key in use; anonymous and malformed reads refused."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target (meta.admin_key_file)")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: names no orgId")

    code, _, _ = _http(ctx, "GET", PLAN.format(org=org), key=False)
    if code not in (401, 403):
        raise Fail(f"anonymous plan read -> {code}, wanted a refusal")
    code, _, _ = _http(ctx, "GET", PLAN.format(org="org..%2Fetc"), key=admin)
    if code not in (400, 404):
        raise Fail(f"malformed org id -> {code}, wanted 400 or 404")

    code, _, body = _http(ctx, "GET", PLAN.format(org=org), key=admin)
    plan = _json(body)
    if code != 200 or not isinstance(plan, dict):
        raise Fail(f"plan for {org} -> {code}, wanted JSON")
    if plan.get("mode") not in ("off", "dry_run", "on"):
        raise Fail(f"mode {plan.get('mode')!r}, wanted off, dry_run or on")
    if plan.get("org_id") != org:
        raise Fail(f"plan names org {plan.get('org_id')!r}, asked for {org}")
    if plan.get("eligible") is not False or plan.get("reason") != "not_archived":
        raise Fail(f"a live org reads eligible={plan.get('eligible')!r} reason={plan.get('reason')!r}; "
                   "wanted eligible=false reason=not_archived")
    if plan.get("archived_at") is not None or plan.get("deadline_at") is not None:
        raise Fail(f"a live org has archived_at={plan.get('archived_at')!r} deadline_at={plan.get('deadline_at')!r}")
    if plan.get("record") is not None:
        raise Fail(f"a live org has an erasure record: {plan.get('record')!r}")
    inv = plan.get("inventory")
    if not isinstance(inv, dict):
        raise Fail("the plan carries no inventory")
    missing = [k for k in INVENTORY_KINDS if not isinstance(inv.get(k), int) or inv[k] < 0]
    if missing:
        raise Fail(f"inventory lacks a count for {missing}")
    if inv["api_keys"] < 1:
        raise Fail(f"inventory counts {inv['api_keys']} API keys for the org whose key made this request")
    ctx.note(f"mode={plan['mode']} home={plan.get('home')} reason={plan['reason']}")
    ctx.metric("org_erasure_inventory_api_keys", inv["api_keys"])
    ctx.metric("org_erasure_inventory_sandboxes", inv["sandboxes"])
