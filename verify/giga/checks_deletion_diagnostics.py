"""Read-only aggregate deletion evidence using the target's existing operator credential.
The flag stays off unless an operator enabled it. No ledger contents are printed.
"""
from checks_meta import _admin_key, _http, _json
from core import Fail, Skip, check

PATH = "/internal/admin/deletion-diagnostics.json"
CAUSES = {"soft_delete", "failed_start_ttl_candidate", "failed_start_retention_candidate",
          "tombstone_retention_candidate", "org_erasure_candidate", "unattributed"}


@check("admin.deletion_diagnostics", "admin", kind="correctness", cost="light")
def deletion_diagnostics(ctx):
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("target provides no operator credential")
    code, _, _ = _http(ctx, "GET", PATH, key=False)
    if code not in (401, 403):
        raise Fail(f"anonymous diagnostic read returned {code}")
    code, _, raw = _http(ctx, "GET", PATH, key=admin)
    if code == 404:
        raise Skip("deletion diagnostics flag is off")
    body = _json(raw)
    if code != 200 or not isinstance(body, dict):
        raise Fail(f"operator diagnostic read returned {code}")
    if set(body) != {"hours", "sample_limit", "truncated", "attribution", "groups"}:
        raise Fail("unexpected diagnostic response fields")
    if body["hours"] != 24 or body["sample_limit"] != 1000 or body["attribution"] != "statement_shape_only":
        raise Fail("diagnostic bounds or attribution changed")
    if not isinstance(body["truncated"], bool) or not isinstance(body["groups"], list):
        raise Fail("invalid diagnostic collection")
    total = 0
    for row in body["groups"]:
        if set(row) != {"cause", "hard_deleted", "had_backup", "count"}:
            raise Fail("unexpected ledger fields exposed")
        if row["cause"] not in CAUSES or type(row["hard_deleted"]) is not bool or type(row["had_backup"]) is not bool:
            raise Fail("invalid diagnostic category")
        if not isinstance(row["count"], str) or not row["count"].isdigit() or int(row["count"]) < 1:
            raise Fail("invalid diagnostic count")
        total += int(row["count"])
    if total > 1000 or body["truncated"] != (total >= 1000):
        raise Fail("ledger sample bound violated")
    code, _, _ = _http(ctx, "GET", PATH + "?hours=0", key=admin)
    if code != 400:
        raise Fail(f"invalid window returned {code}")
    ctx.metric("deletion_diagnostics_sample_rows", total)
    ctx.note("operator aggregate schema and anonymous refusal verified")
