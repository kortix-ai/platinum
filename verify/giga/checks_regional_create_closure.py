"""Authoritative owner closure endpoint refuses anonymous and misdirected peer calls."""
import json

import gutil as g
from core import Fail, Skip, check
from checks_meta import _http


@check("lifecycle.regional_create_closure_auth", "lifecycle", kind="correctness", cost="light")
def regional_create_closure_auth(ctx):
    """Anonymous callers are refused; an admin call for a region this control plane does not own is 409.

    Every request is refused before any database write, with a synthetic identity and a region name no
    deployment uses. It never enables the regional create flag."""
    path = "/internal/regional-creates/close"
    headers = {"Content-Type": "application/json"}
    payload = json.dumps({"orgId": "giga-org", "operationId": "giga-closure", "generation": "1",
                          "ownerRegion": "giga-misdirected-region"}).encode()
    code, _, _ = _http(ctx, "POST", path, key=False, data=payload, headers=headers)
    if code not in (401, 403):
        raise Fail(f"anonymous closure call returned {code}, expected 401 or 403")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise
    invalid = json.dumps({"orgId": "", "operationId": "", "generation": "0", "ownerRegion": ""}).encode()
    code, _, _ = _http(ctx, "POST", path, key=admin, data=invalid, headers=headers)
    if code != 400:
        raise Fail(f"invalid closure identity returned {code}, expected 400")
    code, _, raw = _http(ctx, "POST", path, key=admin, data=payload, headers=headers)
    if code != 409:
        raise Fail(f"misdirected closure call returned {code}, expected 409")
    try:
        answer = json.loads(raw)
    except ValueError:
        answer = {}
    if not isinstance(answer, dict) or answer.get("code") != "wrong_region":
        raise Fail(f"misdirected closure answer {answer!r} did not name wrong_region")
    ctx.metrics["regional_create_closure_misdirected_status"] = code
